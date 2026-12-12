/**
 * Plex tool implementations.
 * All Plex MCP tools with typed args and no `as any` casts.
 */

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { PlexClient, PlexPagingError } from "./client.js";
import { MCPResponse, LibraryMovieRecord, TasteProfile } from "./types.js";
import {
  ExportStore,
  exportTooLargeError,
  libraryExportName,
  randomExportName,
  startExportHeartbeat,
  type ExportFile,
} from "./export-store.js";
import {
  DEFAULT_LIMITS,
  COMPLETION_THRESHOLD,
  PLEX_CONTAINER_SIZE,
  PLEX_FILTERED_SCAN_MAX_PAGES,
  SUMMARY_PREVIEW_LENGTH,
  PLEX_MUTATIVE_OPS_ENV_VAR,
  isMutativeOpsEnabled,
  isContentCompleted,
  RECENCY_HALF_LIFE_DAYS,
  TASTE_TOP_GENRES,
  TASTE_TOP_DIRECTORS,
  TASTE_TOP_ACTORS,
  MIN_WATCHED_FOR_RECOMMENDATIONS,
  SMART_PLAYLIST_LIBTYPE_IDS,
  PLEX_TAGGABLE_TYPE_IDS,
  exportPageTimeoutMs,
  PLEX_OWNER_ACCOUNT_ID,
} from "./constants.js";
import { truncate, validatePlexId, sanitizeSearchQuery, validatePlexMediaContainer, validatePlexTotalSize } from "../shared/utils.js";
import { formatToolPayload } from "../shared/output-format.js";

/**
 * Helper: the paging pair for a request that wants the first `size` items.
 * Plex ignores X-Plex-Container-Size unless X-Plex-Container-Start is sent with it.
 */
function firstPage(size: number) {
  return { "X-Plex-Container-Start": 0, "X-Plex-Container-Size": size };
}

/** Stops an export whose call the client cancelled. The client never sees this error. */
function throwIfExportCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new McpError(ErrorCode.InvalidRequest, "Failed to export library: the request was cancelled");
  }
}

/**
 * The HTTP status a failed request was answered with, or undefined when it got no answer
 * (no connection, a timeout). axios puts it on the error's response; an error that carries
 * only axios's message, "Request failed with status code 401", is read from that.
 */
function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | undefined)?.response?.status;
  if (typeof status === "number") return status;
  const fromMessage = error instanceof Error ? error.message.match(/\bstatus code (\d{3})\b/) : null;
  return fromMessage ? Number(fromMessage[1]) : undefined;
}

/** Helper: wrap a JSON value as an MCP text response */
function jsonResponse(data: unknown): MCPResponse {
  return { content: [{ type: "text", text: formatToolPayload(data, 2) }] };
}

/**
 * Helper: the token owner's own rating of an item, 0-10, or null when they have not rated it.
 * Plex leaves userRating out for unrated items; it is distinct from `rating` and
 * `audienceRating`, which are the critic and audience scores from the metadata agent.
 */
function userRatingOf(item: Record<string, unknown>): number | null {
  const value = item.userRating;
  if (value === undefined || value === null || value === "") return null;
  const rating = Number(value);
  return Number.isFinite(rating) ? rating : null;
}

/** Item kinds get_rated_items lists by default. Seasons are included: Plex apps rate the season, not the show, when a show has a single season. */
const RATED_ITEM_DEFAULT_TYPES = ["movie", "show", "season"] as const;

/** Helper: "/library/metadata/32820" -> "32820"; undefined for any other shape. */
function ratingKeyFromKey(key: unknown): string | undefined {
  return typeof key === "string" ? key.match(/^\/library\/metadata\/(\d+)$/)?.[1] : undefined;
}

/**
 * Helper: the fields that tie an episode or season to its show.
 * Plex's raw parent/grandparent fields change meaning with the item type
 * (an episode's parentTitle is "Season 1", a season's is the show name), so
 * they are normalised here. Empty for movies and shows, so nothing is added.
 */
function showContext(item: Record<string, unknown>) {
  if (item.type === "episode") {
    return {
      showTitle: item.grandparentTitle,
      // History entries carry grandparentKey ("/library/metadata/<id>") but no grandparentRatingKey.
      showRatingKey: item.grandparentRatingKey ?? ratingKeyFromKey(item.grandparentKey),
      seasonNumber: item.parentIndex,
      episodeNumber: item.index,
    };
  }
  if (item.type === "season") {
    return {
      showTitle: item.parentTitle,
      showRatingKey: item.parentRatingKey,
      seasonNumber: item.index,
    };
  }
  return {};
}

/**
 * Helper: whether a result of the unwatched=0 query is fully watched.
 * Plex is exact for items without children (movies, episodes). It also lets
 * partly watched shows and seasons through, and those carry leafCount and
 * viewedLeafCount, so they are checked here.
 */
function isFullyWatched(item: Record<string, unknown>): boolean {
  if (typeof item.leafCount !== "number") return true;
  return item.leafCount > 0 && ((item.viewedLeafCount as number | undefined) ?? 0) >= item.leafCount;
}

/**
 * Helper: percent watched for a library item. Uses the playback offset when there is
 * one; shows and seasons have none, so they use the share of episodes watched. Items
 * with neither are finished, since Plex omits viewOffset once something is watched.
 */
function progressPercent(item: Record<string, unknown>): number {
  if ((item.viewOffset as number) && (item.duration as number)) {
    return Math.round(((item.viewOffset as number) / (item.duration as number)) * 100);
  }
  if (typeof item.leafCount === "number" && item.leafCount > 0) {
    return Math.round((((item.viewedLeafCount as number | undefined) ?? 0) / item.leafCount) * 100);
  }
  return 100;
}

/** The history row type each history filter matches. TV shows appear as their episodes. */
const HISTORY_ROW_TYPES: Record<string, string> = { movie: "movie", show: "episode", episode: "episode", track: "track" };

/** Helper: the history row type for a mediaType, or undefined for "all". Throws on anything else. */
function historyRowType(mediaType: string): string | undefined {
  if (mediaType === "all") return undefined;
  if (!Object.hasOwn(HISTORY_ROW_TYPES, mediaType)) {
    throw new Error(
      `Unknown media type "${mediaType}" for watch history. Expected one of: all, ${Object.keys(HISTORY_ROW_TYPES).join(", ")}`
    );
  }
  return HISTORY_ROW_TYPES[mediaType];
}

type MetadataUpdateInput = {
  ratingKey: string;
  title?: string;
  sortTitle?: string;
  originalTitle?: string;
  summary?: string;
  year?: number;
  contentRating?: string;
  rating?: number;
  tagline?: string;
  studio?: string;
  genres?: unknown[];
  collections?: unknown[];
  roles?: unknown[];
  directors?: unknown[];
};

type EditableTagType = "genre" | "collection" | "role" | "director";

export interface PlexToolsOptions {
  /** HTTP transport: export_library stores files here and returns a resource link instead of a server path. */
  exportStore?: ExportStore;
}

export class PlexTools {
  private machineIdentifier?: string;

  constructor(
    private client: PlexClient,
    private options: PlexToolsOptions = {}
  ) {}

  // ── Core tools ──────────────────────────────────────────────

  async getLibraries(): Promise<MCPResponse> {
    const data = await this.client.makeRequest("/library/sections");
    const validated = validatePlexMediaContainer(data);
    const libraries = (validated.MediaContainer as Record<string, unknown> | undefined)?.Directory as Record<string, unknown>[] || [];

    return jsonResponse({
      libraries: libraries.map((lib) => ({
        key: lib.key,
        title: lib.title,
        type: lib.type,
        scannedAt: lib.scannedAt,
        count: lib.count,
      })),
    });
  }

  async getLibraryItems(
    libraryKey: string,
    type?: string,
    limit: number = DEFAULT_LIMITS.libraryItems,
    offset: number = 0,
    sort?: string
  ): Promise<MCPResponse> {
    validatePlexId(libraryKey, "libraryKey");

    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMITS.libraryItems;
    const safeOffset = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
    const params: Record<string, string | number> = {
      "X-Plex-Container-Start": safeOffset,
      "X-Plex-Container-Size": safeLimit,
    };

    if (type) {
      params.type = this.client.getPlexTypeId(type);
    }
    if (sort) {
      params.sort = sort;
    }

    const data = await this.client.makeRequest(`/library/sections/${libraryKey}/all`, params);
    const container = validatePlexTotalSize(data);
    const items = container.MediaContainer?.Metadata || [];
    const totalSize = container.MediaContainer?.totalSize || 0;

    // Defensive: warn if offset exceeds total size
    const warning =
      safeOffset > totalSize
        ? `offset (${safeOffset}) exceeds total size (${totalSize}); returning empty results`
        : undefined;

    return jsonResponse({
      libraryKey,
      offset: safeOffset,
      limit: safeLimit,
      totalSize,
      ...(warning ? { warning } : {}),
      items: items.map((item) => ({
        ratingKey: item.ratingKey,
        title: item.title,
        originalTitle: item.originalTitle,
        year: item.year,
        type: item.type,
        ...showContext(item),
        guid: item.guid,
        editionTitle: item.editionTitle,
      })),
    });
  }

  async exportLibrary(
    libraryKey: string,
    type?: string,
    outputPath?: string,
    pageSize: number = DEFAULT_LIMITS.exportPageSize,
    signal?: AbortSignal
  ): Promise<MCPResponse> {
    validatePlexId(libraryKey, "libraryKey");
    const exportStore = this.options.exportStore;
    // Over HTTP a session runs one export at a time, so parallel exports cannot each
    // take up to the session's whole limit on disk. A call the client gave up on while
    // it waited does not run: publishing it would evict exports the client still uses.
    const run = async () => {
      throwIfExportCancelled(signal);
      return this.writeLibraryExport(libraryKey, type, outputPath, pageSize, signal);
    };
    return exportStore ? exportStore.runExclusive(run) : run();
  }

  private async writeLibraryExport(
    libraryKey: string,
    type: string | undefined,
    outputPath: string | undefined,
    pageSize: number,
    signal: AbortSignal | undefined
  ): Promise<MCPResponse> {
    const exportStore = this.options.exportStore;
    // Over HTTP the name becomes the resource URI, which must not be guessable.
    const exportName = exportStore ? randomExportName() : libraryExportName(libraryKey);
    const baseExportDir = path.resolve(process.cwd(), "exports");
    let exportPath: string;
    if (exportStore) {
      // The client cannot use a server path, so outputPath is not honoured here.
      try {
        exportPath = await exportStore.reserve(exportName);
      } catch (error) {
        throw this.exportFailure(error);
      }
    } else if (outputPath) {
      if (path.isAbsolute(outputPath)) {
        throw new McpError(ErrorCode.InvalidRequest, "Absolute paths are not allowed for outputPath");
      }

      const resolvedPath = path.resolve(baseExportDir, outputPath);
      const basePrefix = `${baseExportDir}${path.sep}`;
      if (resolvedPath !== baseExportDir && !resolvedPath.startsWith(basePrefix)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          "outputPath must be within the exports directory and must not contain path traversal"
        );
      }
      exportPath = resolvedPath;
    } else {
      exportPath = path.join(baseExportDir, exportName);
    }

    // The store made its own directory. Creating it again here would bring back the
    // directory of a session that closed in the meantime.
    if (!exportStore) {
      await mkdir(path.dirname(exportPath), { recursive: true });
    }

    const safePageSize =
      Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : DEFAULT_LIMITS.exportPageSize;
    const pageTimeoutMs = exportPageTimeoutMs();
    const stream = createWriteStream(exportPath, { encoding: "utf8" });
    let streamError: Error | null = null;
    stream.once("error", (error) => {
      streamError = error as Error;
    });

    // Over HTTP the export must fit in the session's space. Stop as soon as it cannot,
    // rather than write the whole file only to refuse it.
    const maxBytes = exportStore?.maxBytes ?? Infinity;
    let bytesWritten = 0;
    const write = (chunk: string) => {
      bytesWritten += Buffer.byteLength(chunk, "utf8");
      if (bytesWritten > maxBytes) {
        throw exportTooLargeError(maxBytes);
      }
      return this.writeToStream(stream, chunk);
    };

    let offset = 0;
    let totalSize = 0;
    let totalExported = 0;
    let isFirst = true;

    // Tells another server's sweeper that this file is still being written.
    const stopHeartbeat = exportStore ? startExportHeartbeat(exportPath) : undefined;
    try {
      await write("[\n");

      while (true) {
        // A cancelled export stops here, between pages, and the signal below aborts the page in flight.
        throwIfExportCancelled(signal);
        const params: Record<string, string | number> = {
          "X-Plex-Container-Start": offset,
          "X-Plex-Container-Size": safePageSize,
        };
        if (type) {
          params.type = this.client.getPlexTypeId(type);
        }

        const data = await this.client.makeRequest(
          `/library/sections/${libraryKey}/all`,
          params,
          "GET",
          { timeout: pageTimeoutMs, signal }
        );
        const container = data as {
          MediaContainer?: { Metadata?: Record<string, unknown>[]; totalSize?: number };
        };
        const items = container.MediaContainer?.Metadata || [];
        totalSize = typeof container.MediaContainer?.totalSize === "number" ? container.MediaContainer.totalSize : totalSize;

        for (const item of items) {
          if (!isFirst) {
            await write(",\n");
          }

          await write(
            JSON.stringify({
              ratingKey: item.ratingKey,
              title: item.title,
              year: item.year,
              type: item.type,
              ...showContext(item),
              guid: item.guid,
              originalTitle: item.originalTitle,
              editionTitle: item.editionTitle,
            })
          );
          isFirst = false;
          totalExported += 1;
        }

        offset += items.length;
        if (items.length === 0 || (totalSize > 0 && offset >= totalSize)) {
          break;
        }
      }

      await write("\n]\n");
      await this.finishStream(stream);
    } catch (error) {
      // Read before destroy(): destroying with a write still buffered makes the stream
      // emit an error of its own, which would hide the real cause.
      const failure = error instanceof McpError ? error : this.exportFailure(streamError || error);
      stream.destroy();
      await rm(exportPath, { force: true }).catch(() => undefined);
      // An aborted page request fails with axios's "canceled", which is not a server fault.
      throwIfExportCancelled(signal);
      throw failure;
    } finally {
      stopHeartbeat?.();
    }

    const exportType = type || "all";
    const exportedSize = totalSize || totalExported;

    if (exportStore) {
      let file: ExportFile;
      try {
        // Publishing evicts older exports, which a cancelled call must not do.
        throwIfExportCancelled(signal);
        file = await exportStore.publish(exportName);
      } catch (error) {
        // Most likely the session closed while the export ran.
        await rm(exportPath, { force: true }).catch(() => undefined);
        throw this.exportFailure(error);
      }
      return {
        ...jsonResponse({
          exported: true,
          libraryKey,
          type: exportType,
          totalExported,
          totalSize: exportedSize,
          resourceUri: file.uri,
        }),
        resourceLinks: [
          {
            type: "resource_link",
            uri: file.uri,
            name: file.name,
            mimeType: file.mimeType,
            size: file.size,
            description: `Library ${libraryKey} export (${totalExported} items). Fetch it with resources/read.`,
          },
        ],
      };
    }

    return jsonResponse({
      exported: true,
      libraryKey,
      type: exportType,
      outputPath: exportPath,
      totalExported,
      totalSize: exportedSize,
    });
  }

  async searchMedia(
    query: string,
    type?: string,
    libraryKey?: string,
    limit: number = DEFAULT_LIMITS.searchMedia,
    offset: number = 0
  ): Promise<MCPResponse> {
    const sanitizedQuery = sanitizeSearchQuery(query);

    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMITS.searchMedia;
    const safeOffset = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
    const params: Record<string, string | number> = {
      query: sanitizedQuery,
      "X-Plex-Container-Start": safeOffset,
      "X-Plex-Container-Size": safeLimit,
    };
    if (type) {
      params.type = this.client.getPlexTypeId(type);
    }

    if (libraryKey) {
      validatePlexId(libraryKey, "libraryKey");
    }
    const endpoint = libraryKey ? `/library/sections/${libraryKey}/search` : "/search";
    const data = await this.client.makeRequest(endpoint, params);
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const results = container.MediaContainer?.Metadata || [];

    return jsonResponse({
      query: sanitizedQuery,
      libraryKey: libraryKey || "all",
      offset: safeOffset,
      limit: safeLimit,
      results: results.map((item) => ({
        ratingKey: item.ratingKey,
        title: item.title,
        type: item.type,
        ...showContext(item),
        year: item.year,
        summary: item.summary ? truncate(String(item.summary), SUMMARY_PREVIEW_LENGTH) : undefined,
        rating: item.rating,
      })),
    });
  }

  async getPlaylists(): Promise<MCPResponse> {
    const data = await this.client.makeRequest("/playlists");
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const playlists = container.MediaContainer?.Metadata || [];

    return jsonResponse({
      playlists: playlists.map((playlist) => ({
        ratingKey: playlist.ratingKey,
        key: playlist.key,
        title: playlist.title,
        type: playlist.type,
        playlistType: playlist.playlistType,
        smart: playlist.smart,
        leafCount: playlist.leafCount,
        duration: playlist.duration,
        summary: playlist.summary ? truncate(String(playlist.summary), SUMMARY_PREVIEW_LENGTH) : undefined,
        updatedAt: playlist.updatedAt,
        addedAt: playlist.addedAt,
      })),
    });
  }

  async getPlaylistItems(playlistId: string): Promise<MCPResponse> {
    validatePlexId(playlistId, "playlistId");

    const data = await this.client.makeRequest(`/playlists/${playlistId}/items`);
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const items = container.MediaContainer?.Metadata || [];

    return jsonResponse({
      playlistId,
      items: items.map((item) => ({
        playlistItemID: item.playlistItemID,
        ratingKey: item.ratingKey,
        title: item.title,
        type: item.type,
        ...showContext(item),
        year: item.year,
        duration: item.duration,
        summary: item.summary ? truncate(String(item.summary), SUMMARY_PREVIEW_LENGTH) : undefined,
      })),
    });
  }

  async getWatchlist(): Promise<MCPResponse> {
    const data = await this.client.makeDiscoverRequest(
      "/library/sections/watchlist/all",
      { includeCollections: 1, includeExternalMedia: 1 },
      "GET"
    );
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const watchlist = container.MediaContainer?.Metadata || [];
    return jsonResponse({
      watchlist: watchlist.map((item) => ({
        ratingKey: item.ratingKey,
        guid: item.guid,
        title: item.title,
        type: item.type,
        year: item.year,
        summary: item.summary ? truncate(String(item.summary), SUMMARY_PREVIEW_LENGTH) : undefined,
        addedAt: item.watchlistedAt ?? item.addedAt,
      })),
      source: "Plex Discover account watchlist",
    });
  }

  async getEditableFields(ratingKey: string): Promise<MCPResponse> {
    validatePlexId(ratingKey, "ratingKey");

    const data = await this.client.makeRequest(`/library/metadata/${ratingKey}`);
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const item = container.MediaContainer?.Metadata?.[0];

    if (!item) {
      throw new McpError(ErrorCode.InvalidRequest, `Media item not found: ${ratingKey}`);
    }

    const availableTags = {
      genres: (item.Genre as Array<{ tag: string }> | undefined)?.map((g) => g.tag) || [],
      collections: (item.Collection as Array<{ tag: string }> | undefined)?.map((c) => c.tag) || [],
      roles: (item.Role as Array<{ tag: string }> | undefined)?.map((r) => r.tag) || [],
      directors: (item.Director as Array<{ tag: string }> | undefined)?.map((d) => d.tag) || [],
    };

    const editableFields = [
      "title",
      "sortTitle",
      "originalTitle",
      "summary",
      "year",
      "contentRating",
      "rating",
      "tagline",
      "studio",
    ];

    const editableTags = Object.keys(availableTags).filter(
      (key) => availableTags[key as keyof typeof availableTags].length > 0
    );

    // Plex lists a field in `Field` only while it is locked against metadata refreshes.
    const lockedFields = (
      (item.Field as Array<{ name?: string; locked?: boolean }> | undefined) ?? []
    )
      .filter((field) => field.locked && field.name)
      .map((field) => field.name as string);

    return jsonResponse({
      ratingKey,
      type: item.type,
      title: item.title,
      librarySectionID: item.librarySectionID,
      editableFields,
      editableTags,
      availableTags,
      lockedFields,
      notes: [
        "Roles/directors availability depends on agent/library type.",
        "If a tag array is empty, Plex likely won't accept edits for that tag type.",
        "lockedFields uses Plex's own field names (e.g. genre, collection) and lists only fields locked against metadata refreshes.",
      ],
    });
  }

  async getRecentlyAdded(
    limit: number = DEFAULT_LIMITS.recentlyAdded,
    type?: string,
    libraryKey?: string
  ): Promise<MCPResponse> {
    if (Boolean(type) !== Boolean(libraryKey)) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        "type and libraryKey must be given together to list recently added items of one type"
      );
    }

    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMITS.recentlyAdded;
    const params: Record<string, string | number> = {
      "X-Plex-Container-Start": 0,
      "X-Plex-Container-Size": safeLimit,
    };
    let endpoint = "/library/recentlyAdded";
    if (type && libraryKey) {
      // /library/recentlyAdded groups episodes under their season and sorts by the season's addedAt,
      // so a new episode of an existing season never shows up. Listing one type sorts by its own addedAt.
      validatePlexId(libraryKey, "libraryKey");
      endpoint = `/library/sections/${libraryKey}/all`;
      params.type = this.client.getPlexTypeId(type);
      params.sort = "addedAt:desc";
    }

    const data = await this.client.makeRequest(endpoint, params);
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const items = container.MediaContainer?.Metadata || [];

    return jsonResponse({
      recentlyAdded: items.map((item) => ({
        ratingKey: item.ratingKey,
        title: item.title,
        type: item.type,
        ...showContext(item),
        year: item.year,
        addedAt: item.addedAt,
        summary: item.summary ? truncate(String(item.summary), SUMMARY_PREVIEW_LENGTH) : undefined,
      })),
    });
  }

  async getOnDeck(): Promise<MCPResponse> {
    const data = await this.client.makeRequest("/library/onDeck");
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const items = container.MediaContainer?.Metadata || [];

    return jsonResponse({
      onDeck: items.map((item) => ({
        ratingKey: item.ratingKey,
        title: item.title,
        type: item.type,
        ...showContext(item),
        viewOffset: item.viewOffset,
        duration: item.duration,
        lastViewedAt: item.lastViewedAt,
      })),
    });
  }

  async getActiveSessions(): Promise<MCPResponse> {
    const data = await this.client.makeRequest("/status/sessions");
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const items = container.MediaContainer?.Metadata ?? [];

    return jsonResponse({
      activeSessions: items.map((item) => {
        // Plex returns Media as a list (python-plexapi: "media (List<Media>)").
        // The first entry describes the stream actually being played.
        const media = (item.Media as Record<string, unknown>[] | undefined)?.[0];
        const player = item.Player as Record<string, unknown> | undefined;
        const session = item.Session as Record<string, unknown> | undefined;
        const transcode = item.TranscodeSession as Record<string, unknown> | undefined;

        return {
          ratingKey: item.ratingKey,
          sessionKey: item.sessionKey,
          title: item.title,
          type: item.type,
          grandparentTitle: item.grandparentTitle,
          parentTitle: item.parentTitle,
          summary: item.summary
            ? truncate(String(item.summary), SUMMARY_PREVIEW_LENGTH)
            : undefined,
          duration: item.duration,
          viewOffset: item.viewOffset,
          user: (item.User as Record<string, unknown> | undefined)?.title ?? null,
          player: player
            ? { title: player.title, state: player.state, platform: player.platform }
            : null,
          session: session ? { location: session.location } : null,
          transcode: transcode
            ? {
                videoDecision: transcode.videoDecision,
                audioDecision: transcode.audioDecision,
              }
            : null,
          media: media
            ? {
                videoResolution: media.videoResolution,
                videoCodec: media.videoCodec,
                audioCodec: media.audioCodec,
              }
            : null,
        };
      }),
      // Derived from what we actually return — MediaContainer.size can be
      // stale or reflect paging rather than the sessions in this payload.
      sessionCount: items.length,
    });
  }

  async getMediaDetails(ratingKey: string): Promise<MCPResponse> {
    validatePlexId(ratingKey, "ratingKey");
    const data = await this.client.makeRequest(`/library/metadata/${ratingKey}`);
    const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
    const item = container.MediaContainer?.Metadata?.[0];

    if (!item) {
      throw new McpError(ErrorCode.InvalidRequest, `Media item not found: ${ratingKey}`);
    }

    return jsonResponse({
      details: {
        ratingKey: item.ratingKey,
        title: item.title,
        type: item.type,
        ...showContext(item),
        year: item.year,
        summary: item.summary,
        rating: item.rating,
        audienceRating: item.audienceRating,
        // The token owner's own rating (0-10). null, not 0, when they have not rated it:
        // Plex omits the field then, and a watched item is not a liked one.
        userRating: userRatingOf(item),
        lastRatedAt: item.lastRatedAt,
        duration: item.duration,
        genres: (item.Genre as Array<{ tag: string }> | undefined)?.map((g) => g.tag) || [],
        actors: (item.Role as Array<{ tag: string }> | undefined)?.map((r) => r.tag) || [],
        directors: (item.Director as Array<{ tag: string }> | undefined)?.map((d) => d.tag) || [],
        writers: (item.Writer as Array<{ tag: string }> | undefined)?.map((w) => w.tag) || [],
        studios: (item.Studio as Array<{ tag: string }> | undefined)?.map((s) => s.tag) || [],
        addedAt: item.addedAt,
        updatedAt: item.updatedAt,
        viewCount: item.viewCount,
        lastViewedAt: item.lastViewedAt,
      },
    });
  }

  /**
   * Lists the items the token owner has rated themselves, highest rating first.
   * Plex filters on userRating server-side (`userRating>>=0` means "rated above 0");
   * items are checked again here, so an unrated item never shows up even if a server
   * ignores the filter.
   */
  async getRatedItems(
    libraryKey?: string,
    type?: string,
    limit: number = DEFAULT_LIMITS.ratedItems
  ): Promise<MCPResponse> {
    if (libraryKey) validatePlexId(libraryKey, "libraryKey");
    if (type) this.client.getPlexTypeId(type); // rejects unknown types before any request

    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMITS.ratedItems;
    const wantedTypes: readonly string[] = type ? [type] : RATED_ITEM_DEFAULT_TYPES;

    const sectionsData = await this.client.makeRequest("/library/sections");
    const sections = (
      ((validatePlexMediaContainer(sectionsData).MediaContainer as Record<string, unknown> | undefined)
        ?.Directory as Record<string, unknown>[] | undefined) ?? []
    ).filter((section) => !libraryKey || String(section.key) === libraryKey);

    if (libraryKey && sections.length === 0) {
      throw new McpError(ErrorCode.InvalidRequest, `Library not found: ${libraryKey}`);
    }

    // A movie library holds movies; a show library holds shows, seasons and episodes.
    const typesInSection = (sectionType: unknown): string[] =>
      sectionType === "movie"
        ? wantedTypes.filter((t) => t === "movie")
        : sectionType === "show"
          ? wantedTypes.filter((t) => t === "show" || t === "season" || t === "episode")
          : [];

    const rated: Record<string, unknown>[] = [];
    for (const section of sections) {
      for (const itemType of typesInSection(section.type)) {
        const items = await this.client.fetchAllPages(`/library/sections/${section.key}/all`, {
          type: this.client.getPlexTypeId(itemType),
          "userRating>>": 0,
        });
        for (const item of items) {
          const userRating = userRatingOf(item);
          if (userRating === null) continue;
          rated.push({
            ratingKey: item.ratingKey,
            title: item.title,
            type: item.type,
            ...showContext(item),
            year: item.year,
            library: section.title,
            userRating,
            lastRatedAt: item.lastRatedAt,
            rating: item.rating,
            audienceRating: item.audienceRating,
          });
        }
      }
    }

    rated.sort(
      (a, b) =>
        (b.userRating as number) - (a.userRating as number) ||
        (Number(b.lastRatedAt) || 0) - (Number(a.lastRatedAt) || 0)
    );

    return jsonResponse({
      types: wantedTypes,
      libraryKey: libraryKey || "all",
      totalRated: rated.length,
      limit: safeLimit,
      items: rated.slice(0, safeLimit),
      note:
        "userRating is the token owner's own rating (0-10, 2 per star). rating and audienceRating are " +
        "critic and audience scores from the metadata agent, not the user's opinion. Unrated items are not listed.",
    });
  }

  // ── Mutative tools (opt-in) ─────────────────────────────────

  async updateMetadata(input: MetadataUpdateInput): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("update_metadata");
    validatePlexId(input.ratingKey, "ratingKey");

    const params: Record<string, string | number> = {};
    if (input.title !== undefined) params.title = input.title;
    if (input.sortTitle !== undefined) params.titleSort = input.sortTitle;
    if (input.originalTitle !== undefined) params.originalTitle = input.originalTitle;
    if (input.summary !== undefined) params.summary = input.summary;
    if (input.year !== undefined) params.year = input.year;
    if (input.contentRating !== undefined) params.contentRating = input.contentRating;
    if (input.rating !== undefined) params.rating = input.rating;
    if (input.tagline !== undefined) params.tagline = input.tagline;
    if (input.studio !== undefined) params.studio = input.studio;

    const tagInputs = {
      genres: this.normalizeTagList(input.genres),
      collections: this.normalizeTagList(input.collections),
      roles: this.normalizeTagList(input.roles),
      directors: this.normalizeTagList(input.directors),
    };

    const hasTagUpdates =
      input.genres !== undefined ||
      input.collections !== undefined ||
      input.roles !== undefined ||
      input.directors !== undefined;

    if (Object.keys(params).length === 0 && !hasTagUpdates) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        "At least one metadata field must be provided"
      );
    }

    const warnings: string[] = [];
    let anySuccess = false;

    if (Object.keys(params).length > 0) {
      try {
        await this.client.makeRequest(`/library/metadata/${input.ratingKey}`, params, "PUT");
        anySuccess = true;
      } catch (error) {
        warnings.push(`Basic metadata update failed: ${this.getErrorMessage(error)}`);
      }
    }

    const tagResults: Array<Record<string, unknown>> = [];
    if (hasTagUpdates) {
      if (input.genres !== undefined) {
        const result = await this.replaceTagsSafely(input.ratingKey, "genre", tagInputs.genres);
        if (result.success) anySuccess = true;
        tagResults.push(result);
      }
      if (input.collections !== undefined) {
        const result = await this.replaceTagsSafely(input.ratingKey, "collection", tagInputs.collections);
        if (result.success) anySuccess = true;
        tagResults.push(result);
      }
      if (input.roles !== undefined) {
        const result = await this.replaceTagsSafely(input.ratingKey, "role", tagInputs.roles);
        if (result.success) anySuccess = true;
        tagResults.push(result);
      }
      if (input.directors !== undefined) {
        const result = await this.replaceTagsSafely(input.ratingKey, "director", tagInputs.directors);
        if (result.success) anySuccess = true;
        tagResults.push(result);
      }
    }

    return jsonResponse({
      updated: anySuccess,
      ratingKey: input.ratingKey,
      fields: params,
      tagResults: tagResults.length > 0 ? tagResults : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
    });
  }

  async updateMetadataFromJson(
    ratingKey: string,
    metadata: Record<string, unknown>,
    setPosterFromUrl: boolean = false
  ): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("update_metadata_from_json");
    validatePlexId(ratingKey, "ratingKey");
    if (!metadata || typeof metadata !== "object") {
      throw new McpError(ErrorCode.InvalidRequest, "metadata object is required");
    }

    const mapped: MetadataUpdateInput = { ratingKey };
    const normalizeNullable = (value: unknown) => (value === null ? undefined : value);

    if ("title" in metadata) mapped.title = normalizeNullable(metadata.title) as string | undefined;
    if ("sortTitle" in metadata) mapped.sortTitle = normalizeNullable(metadata.sortTitle) as string | undefined;
    if ("originalTitle" in metadata) {
      mapped.originalTitle = normalizeNullable(metadata.originalTitle) as string | undefined;
    }
    if ("summary" in metadata) mapped.summary = normalizeNullable(metadata.summary) as string | undefined;
    if ("year" in metadata && metadata.year !== null && metadata.year !== undefined) mapped.year = metadata.year as number;
    if ("contentRating" in metadata) {
      mapped.contentRating = normalizeNullable(metadata.contentRating) as string | undefined;
    }
    if ("rating" in metadata && metadata.rating !== null && metadata.rating !== undefined) mapped.rating = metadata.rating as number;
    if ("tagline" in metadata) mapped.tagline = normalizeNullable(metadata.tagline) as string | undefined;
    if ("studio" in metadata) mapped.studio = normalizeNullable(metadata.studio) as string | undefined;
    if ("genres" in metadata) mapped.genres = metadata.genres as unknown[];
    if ("collections" in metadata) mapped.collections = metadata.collections as unknown[];
    if ("roles" in metadata) mapped.roles = metadata.roles as unknown[];
    if ("directors" in metadata) mapped.directors = metadata.directors as unknown[];

    const warnings: string[] = [];
    let metadataUpdated = false;
    let posterUpdated = false;

    try {
      const response = await this.updateMetadata(mapped);
      const parsed = this.parseResponseText(response);
      metadataUpdated = Boolean(parsed && (parsed.updated as boolean));
    } catch (error) {
      warnings.push(`Update failed: ${this.getErrorMessage(error)}`);
    }

    if (setPosterFromUrl) {
      const posterUrl =
        ((metadata.images as { posters?: Array<{ url?: string }> } | undefined)?.posters?.[0]?.url as string | undefined);
      if (!posterUrl) {
        warnings.push("Poster update skipped: metadata.images.posters[0].url not found");
      } else {
        const posterResult = await this.setPosterFromUrl(ratingKey, posterUrl);
        posterUpdated = posterResult.success;
        if (posterResult.error) {
          warnings.push(posterResult.error);
        }
      }
    }

    const supportedKeys = new Set([
      "title",
      "sortTitle",
      "originalTitle",
      "summary",
      "year",
      "contentRating",
      "rating",
      "tagline",
      "studio",
      "genres",
      "collections",
      "roles",
      "directors",
      "images",
    ]);
    const ignoredFields = Object.keys(metadata).filter((key) => !supportedKeys.has(key));

    return jsonResponse({
      updated: metadataUpdated || posterUpdated,
      ratingKey,
      appliedFields: Object.fromEntries(
        Object.entries(mapped).filter(([key]) => key !== "ratingKey")
      ),
      ignoredFields,
      warnings: warnings.length > 0 ? warnings : undefined,
    });
  }

  async createPlaylist(
    title: string,
    type: string,
    options: {
      ratingKeys?: string[];
      smart?: boolean;
      librarySectionId?: string;
      libtype?: string;
      smartFilter?: string;
    } = {}
  ): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("create_playlist");
    if (!title) {
      throw new McpError(ErrorCode.InvalidRequest, "title is required");
    }
    if (!type) {
      throw new McpError(ErrorCode.InvalidRequest, "type is required");
    }

    const { ratingKeys, smart, librarySectionId, libtype, smartFilter } = options;
    const isSmart = smart === true;

    // Reject mixing modes — Plex treats these as distinct creation paths.
    if (isSmart && ratingKeys && ratingKeys.length > 0) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        "smart and ratingKeys are mutually exclusive; cannot specify both when creating a playlist"
      );
    }

    const playlistType = this.getPlaylistType(type);
    const machineIdentifier = await this.getMachineIdentifier();
    const uriRoot = `server://${machineIdentifier}/com.plexapp.plugins.library`;

    let uri: string;
    if (isSmart) {
      // Smart playlist — requires a library section to filter against.
      // Plex does not support creating a smart playlist without a section URI.
      if (!librarySectionId) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          "librarySectionId is required when smart=true; smart playlists filter a library section"
        );
      }

      const resolvedLibtype = libtype ?? this.defaultLibtypeFor(playlistType);
      const libtypeId = SMART_PLAYLIST_LIBTYPE_IDS[resolvedLibtype];
      if (libtypeId === undefined) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Unknown libtype "${resolvedLibtype}". Valid values: ${Object.keys(SMART_PLAYLIST_LIBTYPE_IDS).join(", ")}`
        );
      }

      const filterSuffix = smartFilter ? `&${smartFilter.replace(/^&/, "")}` : "";
      uri = `${uriRoot}/library/sections/${librarySectionId}/all?type=${libtypeId}${filterSuffix}`;
    } else {
      // Regular playlist — must be seeded with at least one existing library item.
      // Plex API rejects playlist creation with no uri parameter (issue #48).
      if (!ratingKeys || ratingKeys.length === 0) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          "ratingKeys is required (at least one item) to create a playlist; Plex does not support creating empty playlists via this endpoint"
        );
      }
      // python-plexapi comma-joins all rating keys in a single POST, seeding
      // the playlist fully without follow-up addToPlaylist calls.
      uri = `${uriRoot}/library/metadata/${ratingKeys.join(",")}`;
    }

    const params: Record<string, string | number> = {
      title,
      type: playlistType,
      smart: isSmart ? 1 : 0,
      uri,
    };

    const data = await this.client.makeRequest("/playlists", params, "POST");
    const container = data as { MediaContainer?: { Metadata?: Array<Record<string, unknown>> } };
    const playlist = container.MediaContainer?.Metadata?.[0];

    return jsonResponse({
      created: true,
      smart: isSmart,
      playlist: playlist
        ? {
            ratingKey: playlist.ratingKey,
            title: playlist.title,
            type: playlist.type,
            playlistType: playlist.playlistType,
            smart: playlist.smart,
            leafCount: playlist.leafCount,
          }
        : {
            title,
            type: playlistType,
            leafCount: isSmart ? undefined : ratingKeys?.length,
          },
    });
  }

  async addToPlaylist(playlistId: string, ratingKey: string): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("add_to_playlist");
    validatePlexId(playlistId, "playlistId");
    validatePlexId(ratingKey, "ratingKey");

    const machineIdentifier = await this.getMachineIdentifier();
    const uri = `server://${machineIdentifier}/com.plexapp.plugins.library/library/metadata/${ratingKey}`;
    const attempts = [
      { method: "POST", endpoint: `/playlists/${playlistId}/items`, label: "POST /playlists/{id}/items" },
      { method: "PUT", endpoint: `/playlists/${playlistId}/items`, label: "PUT /playlists/{id}/items" },
    ];

    const errors: string[] = [];
    for (const attempt of attempts) {
      try {
        await this.client.makeRequest(attempt.endpoint, { uri }, attempt.method);
        const verification = await this.isItemInPlaylist(playlistId, ratingKey);
        if (verification.found) {
          return jsonResponse({
            added: true,
            playlistId,
            ratingKey,
            method: attempt.method,
            endpoint: attempt.endpoint,
          });
        }
        errors.push(`${attempt.label}: request succeeded but item was not found in playlist`);
      } catch (error) {
        errors.push(`${attempt.label}: ${this.getErrorMessage(error)}`);
      }
    }

    throw new McpError(
      ErrorCode.InternalError,
      `Unable to add item ${ratingKey} to playlist ${playlistId}. Attempts: ${errors.join(" | ")}`
    );
  }

  async removeFromPlaylist(playlistId: string, playlistItemId: string): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("remove_from_playlist");
    validatePlexId(playlistId, "playlistId");
    validatePlexId(playlistItemId, "playlistItemId");

    await this.client.makeRequest(`/playlists/${playlistId}/items/${playlistItemId}`, {}, "DELETE");
    return jsonResponse({
      removed: true,
      playlistId,
      playlistItemId,
    });
  }

  async clearPlaylist(playlistId: string, confirm: boolean = false): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("clear_playlist");
    validatePlexId(playlistId, "playlistId");

    const data = await this.client.makeRequest(`/playlists/${playlistId}/items`);
    const container = data as { MediaContainer?: { Metadata?: Array<Record<string, unknown>> } };
    const items = container.MediaContainer?.Metadata || [];
    const itemCount = items.length;

    if (!confirm) {
      return jsonResponse({
        preview: true,
        playlistId,
        itemCount,
        confirmationRequired: true,
        message: "Set confirm=true to clear this playlist",
      });
    }

    await this.client.makeRequest(`/playlists/${playlistId}/items`, {}, "DELETE");
    return jsonResponse({
      cleared: true,
      playlistId,
      removedCount: itemCount,
    });
  }

  async deletePlaylist(playlistId: string): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("delete_playlist");
    validatePlexId(playlistId, "playlistId");

    await this.client.makeRequest(`/playlists/${playlistId}`, {}, "DELETE");
    return jsonResponse({
      deleted: true,
      playlistId,
      mediaRetained: true,
      message: "Deleted the playlist only; underlying Plex media was not removed",
    });
  }

  async addToWatchlist(
    input: string | { ratingKey?: string; plexGuid?: string; globalRatingKey?: string }
  ): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("add_to_watchlist");
    const { ratingKey, plexGuid, globalRatingKey } = typeof input === "string" ? { ratingKey: input } : input;
    if ([ratingKey, plexGuid, globalRatingKey].filter((value) => value !== undefined).length !== 1) {
      throw new McpError(ErrorCode.InvalidParams, "Provide exactly one of ratingKey, plexGuid or globalRatingKey");
    }

    let discoverKey: string;
    let guid: string | undefined;
    if (globalRatingKey !== undefined) {
      if (typeof globalRatingKey !== "string" || !/^[A-Za-z0-9_-]+$/.test(globalRatingKey)) {
        throw new McpError(ErrorCode.InvalidParams, "globalRatingKey must be a bare Plex Discover rating key");
      }
      discoverKey = globalRatingKey;
    } else {
      guid = plexGuid !== undefined
        ? this.validatePlexGuid(plexGuid)
        : await this.getPlexGuid(validatePlexId(typeof ratingKey === "string" ? ratingKey : undefined, "ratingKey"));
      discoverKey = this.getGlobalRatingKey(guid);
    }

    await this.client.makeDiscoverRequest("/actions/addToWatchlist", { ratingKey: discoverKey }, "PUT");
    return jsonResponse({ updated: true, action: "add_to_watchlist", ratingKey, plexGuid: guid, globalRatingKey });
  }

  async removeFromWatchlist(
    input: string | { ratingKey?: string; plexGuid?: string }
  ): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("remove_from_watchlist");
    const normalized = typeof input === "string" ? { ratingKey: input } : input;
    if (Boolean(normalized.ratingKey) === Boolean(normalized.plexGuid)) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        "Provide exactly one of ratingKey or plexGuid"
      );
    }
    const plexGuid = normalized.plexGuid
      ? this.validatePlexGuid(normalized.plexGuid)
      : await this.getPlexGuid(validatePlexId(normalized.ratingKey, "ratingKey"));

    await this.client.makeDiscoverRequest(
      "/actions/removeFromWatchlist",
      { ratingKey: this.getGlobalRatingKey(plexGuid) },
      "PUT"
    );
    return jsonResponse({
      updated: true,
      action: "remove_from_watchlist",
      ratingKey: normalized.ratingKey,
      plexGuid,
    });
  }

  async markWatched(ratingKey: string): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("mark_watched");
    validatePlexId(ratingKey, "ratingKey");
    await this.client.markAsWatched(ratingKey);
    return jsonResponse({ updated: true, watched: true, ratingKey });
  }

  async markUnwatched(ratingKey: string): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("mark_unwatched");
    validatePlexId(ratingKey, "ratingKey");
    await this.client.markAsUnwatched(ratingKey);
    return jsonResponse({ updated: true, watched: false, ratingKey });
  }

  async rateMedia(ratingKey: string, rating: number): Promise<MCPResponse> {
    this.requireMutativeOpsEnabled("rate_media");
    validatePlexId(ratingKey, "ratingKey");
    if (!Number.isFinite(rating) || rating < 0 || rating > 10) {
      throw new McpError(ErrorCode.InvalidRequest, "rating must be between 0 and 10");
    }
    await this.client.rateMedia(ratingKey, rating);
    return jsonResponse({ updated: true, ratingKey, rating });
  }

  async getRecentlyWatched(limit: number = DEFAULT_LIMITS.recentlyWatched, mediaType: string = "all"): Promise<MCPResponse> {
    // Resolved before the try so an unknown type isn't swallowed by the fallback below.
    const rowType = historyRowType(mediaType);

    // Primary: use watch history endpoint
    try {
      const history = await this.fetchWatchHistory(limit, undefined, rowType);

      return jsonResponse({
        recentlyWatched: history.watchHistory,
        totalCount: history.totalSessions,
        ...(history.scanCapped && { scanCapped: true }),
        note: "Retrieved from watch history data",
      });
    } catch (error) {
      console.error(`get_recently_watched: watch history failed, using library metadata: ${this.getErrorMessage(error)}`);
      // Fallback: library metadata approach
      try {
        return await this.getRecentlyWatchedFromLibraries(limit, mediaType);
      } catch (fallbackError) {
        console.error(`get_recently_watched: library fallback failed: ${this.getErrorMessage(fallbackError)}`);
        return jsonResponse({
          recentlyWatched: [],
          totalCount: 0,
          error: "Recently watched data not available",
          message: "Unable to retrieve recently watched content from this Plex server",
        });
      }
    }
  }

  /**
   * Page through a listing, keeping rows that pass `keep`, until `limit` are kept or the
   * listing ends. For filters Plex can't apply itself. Stops on a short page, on Plex's
   * totalSize, on a page identical to the last (Plex ignored the offset), or after
   * PLEX_FILTERED_SCAN_MAX_PAGES. The last two are reported as scanCapped, since the
   * listing may hold more matches. So is a request that fails after the first page: the
   * rows kept so far are returned, with the error as `failure` so a caller with a better
   * fallback can still take it. A failing first page throws, as there is nothing to keep.
   * `endsAt` marks the first row of a tail that can hold no
   * more matches: the row and everything after it are dropped and the listing counts as
   * finished.
   */
  private async collectFiltered(
    endpoint: string,
    params: Record<string, string | number>,
    pageSize: number,
    keep: (row: Record<string, unknown>) => boolean,
    limit: number,
    endsAt?: (row: Record<string, unknown>) => boolean
  ): Promise<{ rows: Record<string, unknown>[]; scanCapped: boolean; failure?: unknown }> {
    const kept: Record<string, unknown>[] = [];
    let received = 0;
    let previousKeys: string | undefined;
    let finished = false;
    let failure: unknown;

    for (let page = 0; page < PLEX_FILTERED_SCAN_MAX_PAGES; page++) {
      let data: unknown;
      try {
        data = await this.client.makeRequest(endpoint, {
          ...params,
          "X-Plex-Container-Start": received,
          "X-Plex-Container-Size": pageSize,
        });
      } catch (error) {
        if (page === 0) {
          throw error;
        }
        // Keep what earlier pages gave; finished stays false, so the result is scanCapped.
        console.error(
          `collectFiltered: page ${page + 1} of ${endpoint} failed, returning ${kept.length} rows read so far: ${this.getErrorMessage(error)}`
        );
        failure = error;
        break;
      }
      const container = (data as { MediaContainer?: { Metadata?: Record<string, unknown>[]; totalSize?: unknown } })
        .MediaContainer;
      const rows = container?.Metadata || [];

      const keys = JSON.stringify(rows.map((row) => row.historyKey ?? row.ratingKey));
      if (keys === previousKeys) {
        break;
      }
      previousKeys = keys;

      const end = endsAt ? rows.findIndex(endsAt) : -1;
      kept.push(...(end < 0 ? rows : rows.slice(0, end)).filter(keep));
      received += rows.length;

      const totalSize = container?.totalSize;
      if (
        end >= 0 ||
        kept.length >= limit ||
        rows.length < pageSize ||
        (typeof totalSize === "number" && received >= totalSize)
      ) {
        finished = true;
        break;
      }
    }

    return { rows: kept.slice(0, limit), scanCapped: !finished, ...(failure !== undefined && { failure }) };
  }

  /**
   * Session history from Plex's history endpoint, as data. Throws if the
   * endpoint fails on its first request; callers choose their own fallback. With a
   * type filter the history is paged: a later page that fails returns the rows kept
   * so far, flagged scanCapped. If none were kept it throws as well.
   * Callers that need data use this and not getWatchHistory, whose text may be TOON
   * instead of JSON.
   */
  private async fetchWatchHistory(
    limit: number,
    userId: string | undefined,
    rowType: string | undefined
  ): Promise<{ watchHistory: Record<string, unknown>[]; totalSessions: number; scanCapped?: boolean }> {
    const endpoint = "/status/sessions/history/all";
    const params: Record<string, string | number> = { sort: "viewedAt:desc" };
    if (userId) {
      params.accountID = userId;
    }

    let sessions: Record<string, unknown>[];
    let scanCapped = false;
    if (rowType === undefined) {
      // Plex ignores X-Plex-Container-Size here unless X-Plex-Container-Start is sent too.
      const data = await this.client.makeRequest(endpoint, {
        ...params,
        "X-Plex-Container-Start": 0,
        "X-Plex-Container-Size": limit,
      });
      const container = data as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
      sessions = container.MediaContainer?.Metadata || [];
    } else {
      // The type filter is ours, not Plex's, so page until there are enough matches.
      const pageLimit = Math.max(1, limit);
      let failure: unknown;
      ({ rows: sessions, scanCapped, failure } = await this.collectFiltered(
        endpoint,
        params,
        Math.max(pageLimit, 100),
        (session) => session.type === rowType,
        pageLimit
      ));
      if (failure !== undefined && sessions.length === 0) {
        throw failure;
      }
    }

    return {
      ...(scanCapped && { scanCapped: true }),
      watchHistory: sessions.map((session) => ({
        sessionKey: session.sessionKey,
        ratingKey: session.ratingKey,
        title: session.title,
        type: session.type,
        ...showContext(session),
        year: session.year,
        viewedAt: session.viewedAt,
        duration: session.duration,
        viewOffset: session.viewOffset,
        user: (session.User as { title?: string } | undefined)?.title,
        player: (session.Player as { title?: string } | undefined)?.title,
        platform: (session.Player as { platform?: string } | undefined)?.platform,
        progress:
          (session.viewOffset as number) && (session.duration as number)
            ? Math.round(((session.viewOffset as number) / (session.duration as number)) * 100)
            : 0,
        completed: isContentCompleted(
          session.duration as number | undefined,
          session.viewOffset as number | undefined,
          1 // viewCount always > 0 for watched items
        ),
      })),
      totalSessions: sessions.length,
    };
  }

  async getWatchHistory(
    limit: number = DEFAULT_LIMITS.watchHistory,
    userId?: string,
    mediaType: string = "all"
  ): Promise<MCPResponse> {
    // Resolved before the try so an unknown type isn't swallowed by the fallback below.
    const rowType = historyRowType(mediaType);

    try {
      // Primary: session history endpoint
      return jsonResponse(await this.fetchWatchHistory(limit, userId, rowType));
    } catch (error) {
      console.error(`get_watch_history: watch history failed, using library metadata: ${this.getErrorMessage(error)}`);
      // Fallback: build pseudo-history from library metadata, read as the requested account
      try {
        const tools = userId === undefined ? this : new PlexTools(await this.clientForAccount(userId), this.options);
        return await tools.getWatchHistoryFromLibraries(limit, mediaType);
      } catch (fallbackError) {
        console.error(`get_watch_history: library fallback failed: ${this.getErrorMessage(fallbackError)}`);
        return jsonResponse({
          error: "Watch history not available",
          message: "Unable to retrieve watch history from this Plex server",
          suggestion: "This feature may require Plex Pass or detailed logging to be enabled",
          // Says why no rows came back for this user rather than the configured account's.
          ...(userId !== undefined && { reason: this.getErrorMessage(fallbackError) }),
          watchHistory: [],
        });
      }
    }
  }

  // ── Extended / analytics tools ──────────────────────────────

  async getFullyWatched(
    libraryKey?: string,
    mediaType: string = "all",
    limit: number = DEFAULT_LIMITS.fullyWatched
  ): Promise<MCPResponse> {
    // Resolved before the try so an unknown type isn't swallowed by the fallback below.
    const typeId = mediaType !== "all" ? this.client.getPlexTypeId(mediaType) : undefined;

    try {
      let endpoint = "/library/all";
      // Plex omits viewOffset from finished items, so completion can't be judged from the
      // returned items. Ask Plex instead, with the query behind its own "Recently Watched"
      // hub: watched at least once (unwatched=0) and not in progress (viewOffset=0).
      const params: Record<string, string | number> = {
        sort: "lastViewedAt:desc",
        unwatched: 0,
        viewOffset: 0,
      };

      if (libraryKey) {
        validatePlexId(libraryKey, "libraryKey");
        endpoint = `/library/sections/${libraryKey}/all`;
      }
      if (typeId !== undefined) {
        params.type = typeId;
      }

      // isFullyWatched can still drop partly watched shows, so page in twice the limit
      // until enough survive.
      const pageLimit = Math.max(1, limit);
      const { rows: items, scanCapped } = await this.collectFiltered(endpoint, params, pageLimit * 2, isFullyWatched, pageLimit);

      return jsonResponse({
        ...(scanCapped && { scanCapped: true }),
        fullyWatched: items.map((item) => ({
          ratingKey: item.ratingKey,
          title: item.title,
          type: item.type,
          ...showContext(item),
          year: item.year,
          viewCount: item.viewCount,
          lastViewedAt: item.lastViewedAt,
          duration: item.duration,
          viewOffset: item.viewOffset,
          completionPercent:
            (item.duration as number) && (item.viewOffset as number)
              ? Math.round(((item.viewOffset as number) / (item.duration as number)) * 100)
              : 100,
          rating: item.rating,
          summary: truncate((item.summary as string) || "", SUMMARY_PREVIEW_LENGTH),
        })),
        totalCount: items.length,
        libraryKey: libraryKey || "all",
        mediaType,
      });
    } catch {
      // Fallback: iterate libraries
      try {
        return await this.getFullyWatchedFromLibraries(libraryKey, mediaType, limit);
      } catch {
        return jsonResponse({
          error: "Fully watched data not available",
          message: "Unable to retrieve watched content from this Plex server",
          suggestion: "Check server permissions and ensure libraries are accessible",
          fullyWatched: [],
        });
      }
    }
  }

  async getWatchStats(timeRange: number = 30, statType: string = "plays"): Promise<MCPResponse> {
    const fromDate = Math.floor((Date.now() - timeRange * 24 * 60 * 60 * 1000) / 1000);

    try {
      // Plex filters by time and the pages are walked until the range is exhausted. An
      // unsorted history comes back oldest first, so a fixed cap would drop the range.
      const sessions = await this.client.fetchAllPages("/status/sessions/history/all", { "viewedAt>": fromDate });

      const filteredSessions = sessions.filter(
        (session) => (session.viewedAt as number) && (session.viewedAt as number) >= fromDate
      );

      let stats: Record<string, unknown>;
      switch (statType) {
        case "plays":
          stats = this.calculatePlayStats(filteredSessions);
          break;
        case "duration":
          stats = this.calculateDurationStats(filteredSessions);
          break;
        case "users":
          stats = this.calculateUserStats(filteredSessions);
          break;
        case "libraries":
          stats = this.calculateLibraryStats(filteredSessions);
          break;
        case "platforms":
          stats = this.calculatePlatformStats(filteredSessions);
          break;
        default:
          stats = this.calculatePlayStats(filteredSessions);
      }

      return jsonResponse({
        timeRange: `${timeRange} days`,
        statType,
        totalSessions: filteredSessions.length,
        stats,
      });
    } catch (error) {
      if (error instanceof PlexPagingError) {
        // The history endpoint works but the walk broke partway: stats over a part of the
        // range would be wrong, and the library overview would be a different answer.
        console.error(`get_watch_stats: ${error.message}`);
        return jsonResponse({
          timeRange: `${timeRange} days`,
          statType,
          error: "Watch history could not be read completely",
          message: error.message,
        });
      }
      // The first history request failed, so the endpoint itself is unusable. Fall back to
      // the library overview, but say why, so a 401 is not mistaken for an empty history.
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`get_watch_stats: history unavailable, showing library overview: ${reason}`);
      return await this.getBasicStats(timeRange, statType, reason);
    }
  }

  async getUserStats(timeRange: number = 30): Promise<MCPResponse> {
    try {
      const data = await this.client.makeRequest("/accounts");
      const container = data as { MediaContainer?: { Account?: Record<string, unknown>[] } };
      const users = container.MediaContainer?.Account || [];

      return jsonResponse({
        users: users.map((user) => ({
          id: user.id,
          name: user.name,
          email: user.email,
        })),
        totalUsers: users.length,
      });
    } catch {
      return jsonResponse({
        message: "User statistics not available",
        error: "Unable to access user data",
      });
    }
  }

  async getLibraryStats(libraryKey?: string): Promise<MCPResponse> {
    if (libraryKey) {
      validatePlexId(libraryKey, "libraryKey");
      const data = await this.client.makeRequest(`/library/sections/${libraryKey}`);
      const container = data as { MediaContainer?: { Directory?: Record<string, unknown>[] } };
      const library = container.MediaContainer?.Directory?.[0];

      if (!library) {
        throw new McpError(ErrorCode.InvalidRequest, `Library not found: ${libraryKey}`);
      }

      return jsonResponse({
        library: {
          key: library.key,
          title: library.title,
          type: library.type,
          count: library.count,
          scannedAt: library.scannedAt,
          updatedAt: library.updatedAt,
          language: library.language,
          locations: (library.Location as Array<{ path: string }> | undefined)?.map((loc) => loc.path) || [],
        },
      });
    } else {
      const data = await this.client.makeRequest("/library/sections");
      const container = data as { MediaContainer?: { Directory?: Record<string, unknown>[] } };
      const libraries = container.MediaContainer?.Directory || [];

      return jsonResponse({
        libraries: libraries.map((lib) => ({
          key: lib.key,
          title: lib.title,
          type: lib.type,
          count: lib.count,
          scannedAt: lib.scannedAt,
        })),
        totalLibraries: libraries.length,
      });
    }
  }

  async getPopularContent(
    timeRange: number = 30,
    metric: string = "plays",
    mediaType: string = "all",
    limit: number = DEFAULT_LIMITS.popularContent
  ): Promise<MCPResponse> {
    try {
      let allContent: Record<string, unknown>[] = [];
      const typeId = mediaType !== "all" ? this.client.getPlexTypeId(mediaType) : undefined;
      // The merge keeps the top `limit`, which one library may hold entirely, so each library
      // is asked for at least `limit` rows.
      const pageSize = Math.max(limit, PLEX_CONTAINER_SIZE);

      const scanCapped = await this.scanLibraries(async (library) => {
        const endpoint = `/library/sections/${library.key}/all`;
        const params: Record<string, string | number> = {};
        if (typeId !== undefined) {
          params.type = typeId;
        }

        if (metric === "plays") {
          // Most played first: views come first, so one page holds the top rows.
          const contentData = await this.client.makeRequest(endpoint, {
            ...params,
            ...firstPage(pageSize),
            sort: "viewCount:desc",
          });
          const container = contentData as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
          allContent.push(...(container.MediaContainer?.Metadata || []));
        } else {
          const recent = await this.viewedByRecency(endpoint, params, limit);
          allContent.push(...recent.rows);
          return recent.scanCapped;
        }
      });

      let filteredContent = allContent.filter((item) => (item.viewCount as number) > 0);

      if (metric === "plays") {
        filteredContent.sort((a, b) => ((b.viewCount as number) || 0) - ((a.viewCount as number) || 0));
      } else {
        filteredContent.sort((a, b) => ((b.lastViewedAt as number) || 0) - ((a.lastViewedAt as number) || 0));
      }

      filteredContent = filteredContent.slice(0, limit);

      return jsonResponse({
        ...(scanCapped && { scanCapped: true }),
        metric,
        mediaType,
        timeRange: `${timeRange} days`,
        popularContent: filteredContent.map((item) => ({
          ratingKey: item.ratingKey,
          title: item.title,
          type: item.type,
          ...showContext(item),
          year: item.year,
          viewCount: item.viewCount,
          lastViewedAt: item.lastViewedAt,
          rating: item.rating,
          duration: item.duration,
        })),
      });
    } catch (error) {
      throw new McpError(ErrorCode.InternalError, `Error getting popular content: ${error}`);
    }
  }

  // ── Private helpers ─────────────────────────────────────────

  /**
   * A stream that failed to open, or failed earlier, is destroyed: a write to it returns
   * false and no drain or error follows, so waiting on one would never end.
   */
  private assertStreamUsable(stream: ReturnType<typeof createWriteStream>): void {
    if (stream.destroyed) {
      throw stream.errored ?? new Error("The export file was closed before the export finished");
    }
  }

  private async writeToStream(stream: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
    this.assertStreamUsable(stream);
    if (stream.write(chunk)) {
      return;
    }
    this.assertStreamUsable(stream);
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        stream.off("error", onError);
        resolve();
      };
      const onError = (error: unknown) => {
        stream.off("drain", onDrain);
        reject(error);
      };

      stream.once("drain", onDrain);
      stream.once("error", onError);
    });
  }

  private async finishStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
    this.assertStreamUsable(stream);
    await new Promise<void>((resolve, reject) => {
      stream.once("finish", () => resolve());
      stream.once("error", (error) => reject(error));
      stream.end();
    });
  }

  private requireMutativeOpsEnabled(toolName: string): void {
    if (isMutativeOpsEnabled()) {
      return;
    }
    throw new McpError(
      ErrorCode.InvalidRequest,
      `${toolName} is disabled. Set ${PLEX_MUTATIVE_OPS_ENV_VAR}=true to enable mutative Plex tools.`
    );
  }

  private getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * The error a failed export reports. A filesystem error names a file on the server, which
   * an HTTP client must not see, so it gets a generic message and the details go to the log.
   * Over stdio the client runs on the same machine and the path helps, so it is kept.
   */
  private exportFailure(error: unknown): McpError {
    if (error instanceof McpError) return error;
    if (this.options.exportStore && typeof (error as NodeJS.ErrnoException | undefined)?.path === "string") {
      console.error("Library export failed:", error);
      return new McpError(ErrorCode.InternalError, "Failed to export library: the server could not write the export file");
    }
    return new McpError(ErrorCode.InternalError, `Failed to export library: ${this.getErrorMessage(error)}`);
  }

  private parseResponseText(response: MCPResponse): Record<string, unknown> | undefined {
    const text = response.content?.[0]?.text;
    if (!text) return undefined;
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }

  private normalizeTagList(input: unknown[] | undefined): string[] {
    if (!input || !Array.isArray(input)) return [];
    return input
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as { tag?: unknown }).tag === "string") {
          return (item as { tag: string }).tag;
        }
        return "";
      })
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
  }

  private async replaceTagsSafely(
    ratingKey: string,
    tag: EditableTagType,
    desiredTags: string[]
  ): Promise<Record<string, unknown>> {
    const { item, libraryKey } = await this.getMediaContext(ratingKey);
    const currentTags = this.getCurrentTags(item, tag);

    const desiredSet = new Set(desiredTags);
    const currentSet = new Set(currentTags);
    const toAdd = desiredTags.filter((value) => !currentSet.has(value));
    const toRemove = currentTags.filter((value) => !desiredSet.has(value));
    const warnings: string[] = [];
    let success = false;
    // Lock the field only if tags remain. Decided once from the final set so the removal
    // in a replace doesn't drop the lock the add just set, and an emptied field isn't pinned.
    const locked = desiredTags.length > 0;

    // Add first, remove second to avoid data loss on partial failures.
    let addFailed = false;
    if (toAdd.length > 0) {
      try {
        await this.editTagsForItem(ratingKey, libraryKey, item, tag, toAdd, false, locked);
        success = true;
      } catch (error) {
        addFailed = true;
        warnings.push(`Failed adding ${tag} tags: ${this.getErrorMessage(error)}`);
      }
    }

    // If the add failed, removing now could leave the field empty (and locked), losing the old tags.
    let removed = toRemove;
    if (toRemove.length > 0 && addFailed) {
      removed = [];
      warnings.push(`Skipped removing ${tag} tags because adding the new ones failed`);
    } else if (toRemove.length > 0) {
      try {
        await this.editTagsForItem(ratingKey, libraryKey, item, tag, toRemove, true, locked);
        success = true;
      } catch (error) {
        warnings.push(`Failed removing ${tag} tags: ${this.getErrorMessage(error)}`);
      }
    }

    // An empty field can still be locked (e.g. by an edit made before #205 was fixed). With nothing
    // to add or remove, clear the lock on its own so a refresh can fill the field again. This only
    // fires when Plex reports the lock under the same name the tool edits.
    let unlocked = false;
    if (desiredTags.length === 0 && toAdd.length === 0 && toRemove.length === 0 && this.isFieldLocked(item, tag)) {
      try {
        await this.editTagsForItem(ratingKey, libraryKey, item, tag, [], false, false);
        success = true;
        unlocked = true;
      } catch (error) {
        warnings.push(`Failed unlocking ${tag}: ${this.getErrorMessage(error)}`);
      }
    }

    return {
      tag,
      success,
      added: toAdd,
      removed,
      unlocked: unlocked || undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  private isFieldLocked(item: Record<string, unknown>, field: string): boolean {
    const fields = Array.isArray(item.Field) ? (item.Field as Array<{ name?: string; locked?: boolean }>) : [];
    // Same test as getEditableFields' lockedFields, so the two never disagree about a field.
    return fields.some((entry) => entry.name === field && Boolean(entry.locked));
  }

  private getCurrentTags(item: Record<string, unknown>, tag: EditableTagType): string[] {
    const list = (() => {
      switch (tag) {
        case "genre":
          return item.Genre as Array<{ tag: string }> | undefined;
        case "collection":
          return item.Collection as Array<{ tag: string }> | undefined;
        case "director":
          return item.Director as Array<{ tag: string }> | undefined;
        case "role":
          return item.Role as Array<{ tag: string }> | undefined;
      }
    })();
    return (Array.isArray(list) ? list : []).map((entry) => entry.tag).filter(Boolean);
  }

  private async editTagsForItem(
    ratingKey: string,
    libraryKey: string,
    item: Record<string, unknown>,
    tag: EditableTagType,
    items: string[],
    remove: boolean,
    locked: boolean
  ): Promise<void> {
    validatePlexId(libraryKey, "libraryKey");
    const params: Record<string, string | number> = {
      id: ratingKey,
      type: this.getTaggableTypeId(item, ratingKey),
      ...this.buildTagParams(tag, items, locked, remove),
    };

    await this.client.makeRequest(`/library/sections/${libraryKey}/all`, params, "PUT");
  }

  private getTaggableTypeId(item: Record<string, unknown>, ratingKey: string): number {
    const itemType = String(item.type);
    if (itemType === "photo") {
      const key = `/library/metadata/${ratingKey}`;
      if (item.key === `${key}/children`) return PLEX_TAGGABLE_TYPE_IDS.photoalbum;
      if (item.key === key && Array.isArray(item.Media) && item.Media.length > 0) return PLEX_TAGGABLE_TYPE_IDS.photo;
      throw new Error("Cannot distinguish this photo from a photo album using its Plex metadata");
    }
    if (!Object.hasOwn(PLEX_TAGGABLE_TYPE_IDS, itemType)) {
      throw new Error(
        `Unknown media type "${itemType}". Expected one of: ${Object.keys(PLEX_TAGGABLE_TYPE_IDS).join(", ")}`
      );
    }
    return PLEX_TAGGABLE_TYPE_IDS[itemType];
  }

  private buildTagParams(tag: string, items: string[], locked: boolean, remove: boolean): Record<string, string | number> {
    const data: Record<string, string | number> = {
      [`${tag}.locked`]: locked ? 1 : 0,
    };

    if (remove) {
      data[`${tag}[].tag.tag-`] = items.join(",");
      return data;
    }

    items.forEach((item, index) => {
      data[`${tag}[${index}].tag.tag`] = item;
    });
    return data;
  }

  private async getMediaContext(ratingKey: string): Promise<{ item: Record<string, unknown>; libraryKey: string }> {
    validatePlexId(ratingKey, "ratingKey");
    const data = await this.client.makeRequest(`/library/metadata/${ratingKey}`);
    const container = data as { MediaContainer?: { Metadata?: Array<Record<string, unknown>> } };
    const item = container.MediaContainer?.Metadata?.[0];
    if (!item) {
      throw new McpError(ErrorCode.InvalidRequest, `Media item not found: ${ratingKey}`);
    }

    const libraryKey =
      (item.librarySectionID as string | number | undefined) ||
      (item.librarySectionKey as string | number | undefined) ||
      ((item.librarySection as { key?: string | number } | undefined)?.key as string | number | undefined);
    if (!libraryKey) {
      throw new McpError(
        ErrorCode.InternalError,
        "Unable to determine library section key for the media item"
      );
    }

    return { item, libraryKey: String(libraryKey) };
  }

  private async getPlexGuid(ratingKey: string): Promise<string> {
    const data = await this.client.makeRequest(`/library/metadata/${ratingKey}`);
    const container = data as { MediaContainer?: { Metadata?: Array<Record<string, unknown>> } };
    return this.validatePlexGuid(container.MediaContainer?.Metadata?.[0]?.guid);
  }

  private validatePlexGuid(value: unknown): string {
    if (typeof value !== "string" || !/^plex:\/\/(movie|show)\/[A-Za-z0-9_-]+$/.test(value)) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        "Watchlist items must be matched with the Plex Movie or Plex TV Series agent"
      );
    }
    return value;
  }

  private getGlobalRatingKey(plexGuid: string): string {
    return plexGuid.slice(plexGuid.lastIndexOf("/") + 1);
  }

  private async setPosterFromUrl(
    ratingKey: string,
    url: string
  ): Promise<{ success: boolean; error?: string }> {
    validatePlexId(ratingKey, "ratingKey");
    if (!url) {
      return { success: false, error: "Poster update skipped: poster url is required" };
    }

    const attempts = [
      { endpoint: `/library/metadata/${ratingKey}/posters`, method: "POST", label: "POST /posters" },
      { endpoint: `/library/metadata/${ratingKey}/posters`, method: "PUT", label: "PUT /posters" },
    ];
    const errors: string[] = [];

    for (const attempt of attempts) {
      try {
        await this.client.makeRequest(attempt.endpoint, { url }, attempt.method);
        return { success: true };
      } catch (error) {
        errors.push(`${attempt.label}: ${this.getErrorMessage(error)}`);
      }
    }

    return { success: false, error: `Poster update failed. Attempts: ${errors.join(" | ")}` };
  }

  private async getMachineIdentifier(): Promise<string> {
    if (this.machineIdentifier) {
      return this.machineIdentifier;
    }

    const data = await this.client.makeRequest("/identity");
    const machineIdentifier = (data as { MediaContainer?: { machineIdentifier?: string } })
      .MediaContainer?.machineIdentifier;
    if (!machineIdentifier) {
      throw new McpError(
        ErrorCode.InternalError,
        "Unable to determine Plex machine identifier. Check server access and token."
      );
    }
    this.machineIdentifier = machineIdentifier;
    return machineIdentifier;
  }

  private async isItemInPlaylist(playlistId: string, ratingKey: string): Promise<{ found: boolean }> {
    validatePlexId(playlistId, "playlistId");
    try {
      const data = await this.client.makeRequest(`/playlists/${playlistId}/items`, {
        "X-Plex-Container-Start": 0,
        "X-Plex-Container-Size": 2000,
      });
      const container = data as { MediaContainer?: { Metadata?: Array<Record<string, unknown>> } };
      const items = container.MediaContainer?.Metadata || [];
      return {
        found: items.some((item) => String(item.ratingKey) === String(ratingKey)),
      };
    } catch {
      return { found: false };
    }
  }

  private getPlaylistType(type: string): "video" | "audio" | "photo" {
    if (type === "video" || type === "audio" || type === "photo") {
      return type;
    }
    const map: Record<string, "video" | "audio"> = {
      movie: "video",
      show: "video",
      episode: "video",
      artist: "audio",
      album: "audio",
      track: "audio",
    };
    return map[type] || "video";
  }

  /**
   * Default libtype for a smart playlist when the caller didn't specify one.
   * Maps the outer playlist type to a sensible leaf content type.
   */
  private defaultLibtypeFor(playlistType: "video" | "audio" | "photo"): string {
    if (playlistType === "audio") return "track";
    if (playlistType === "photo") return "photo";
    return "movie";
  }

  /**
   * One library's most recently viewed items with a completed view, newest first, up to
   * `limit`; the merged top `limit` may come from this library alone. In-progress items sit
   * among the views in lastViewedAt order and are filtered out, so the library is paged until
   * `limit` views survive. Plex sorts never-viewed items, which have no lastViewedAt, last:
   * the first one ends the walk, so a library with few views is read once.
   */
  private async viewedByRecency(
    endpoint: string,
    params: Record<string, string | number>,
    limit: number
  ): Promise<{ rows: Record<string, unknown>[]; scanCapped: boolean }> {
    const pageLimit = Math.max(1, limit);
    // A page of 2 × limit leaves room for up to `limit` in-progress items, so a library
    // with a few of them among its views is still read in one request.
    return this.collectFiltered(
      endpoint,
      { ...params, sort: "lastViewedAt:desc" },
      Math.max(2 * pageLimit, 100),
      (item) => Boolean(item.lastViewedAt) && (item.viewCount as number) > 0,
      pageLimit,
      (item) => !item.lastViewedAt
    );
  }

  /** Returns true if a library was skipped or its reader reported a partial page scan. */
  private async scanLibraries(
    read: (library: Record<string, unknown>) => Promise<boolean | void>,
    libraryKey?: string
  ): Promise<boolean> {
    const data = await this.client.makeRequest("/library/sections");
    const { MediaContainer } = data as { MediaContainer?: { Directory?: Record<string, unknown>[] } };
    let readAny = false;
    let partial = false;
    for (const library of MediaContainer?.Directory ?? []) {
      if (libraryKey && String(library.key) !== libraryKey) continue;
      try {
        const capped = await read(library);
        readAny = true;
        if (capped) partial = true;
      } catch (error) {
        partial = true;
        console.error(`Skipping Plex library ${library.key}: ${this.getErrorMessage(error)}`);
      }
    }
    if (partial && !readAny) throw new Error("Unable to read any of the requested Plex libraries");
    return partial;
  }

  private async getRecentlyWatchedFromLibraries(limit: number, mediaType: string): Promise<MCPResponse> {
    let allRecentItems: Record<string, unknown>[] = [];
    const typeId = mediaType !== "all" ? this.client.getPlexTypeId(mediaType) : undefined;

    const scanCapped = await this.scanLibraries(async (library) => {
      const params: Record<string, string | number> = {};
      if (typeId !== undefined) {
        params.type = typeId;
      }

      const recent = await this.viewedByRecency(`/library/sections/${library.key}/all`, params, limit);
      allRecentItems.push(...recent.rows);
      return recent.scanCapped;
    });

    allRecentItems.sort((a, b) => ((b.lastViewedAt as number) || 0) - ((a.lastViewedAt as number) || 0));
    allRecentItems = allRecentItems.slice(0, limit);

    return jsonResponse({
      ...(scanCapped && { scanCapped: true }),
      recentlyWatched: allRecentItems.map((item) => ({
        ratingKey: item.ratingKey,
        title: item.title,
        type: item.type,
        ...showContext(item),
        year: item.year,
        lastViewedAt: item.lastViewedAt,
        viewCount: item.viewCount,
        duration: item.duration,
        viewOffset: item.viewOffset || 0,
        progress: progressPercent(item),
      })),
      totalCount: allRecentItems.length,
      note: "Retrieved from library metadata",
    });
  }

  /**
   * A client that reads this server as one account. Plex reports watch state (viewCount,
   * lastViewedAt) for the account whose token makes the request, and library listings take
   * no account parameter, so another account's views need that account's own token. plex.tv
   * lists it only to the server owner, so a successful lookup also shows the configured
   * token is the owner's, which the server knows as PLEX_OWNER_ACCOUNT_ID.
   */
  private async clientForAccount(accountId: string): Promise<PlexClient> {
    const machineIdentifier = await this.getMachineIdentifier();
    let token: string | undefined;
    try {
      token = await this.client.getAccountServerToken(machineIdentifier, accountId);
    } catch (error) {
      const reason = this.getErrorMessage(error);
      // Only a refusal says anything about whose token this is. An outage, a rate limit or
      // a failed connection would send the owner looking for a token problem.
      const status = httpStatusOf(error);
      if (status !== 401 && status !== 403) {
        throw new Error(
          `Cannot read account ${accountId}'s watch state: the plex.tv lookup of this server's users failed: ${reason}`
        );
      }
      throw new Error(
        `Cannot read account ${accountId}'s watch state: plex.tv lists this server's users only to the server owner's token, ` +
          `so a non-owner PLEX_TOKEN cannot specify userId; omit it to use PLEX_TOKEN's own account: ${reason}`
      );
    }
    if (token) {
      return this.client.withToken(token);
    }
    if (accountId === PLEX_OWNER_ACCOUNT_ID) {
      return this.client;
    }
    throw new Error(`No access token for account ${accountId}: plex.tv does not list it as a user of this server`);
  }

  private async getWatchHistoryFromLibraries(limit: number, mediaType: string = "all"): Promise<MCPResponse> {
    let allViewedItems: Record<string, unknown>[] = [];
    const typeId = mediaType !== "all" ? this.client.getPlexTypeId(mediaType) : undefined;

    const scanCapped = await this.scanLibraries(async (library) => {
      const params: Record<string, string | number> = {};
      if (typeId !== undefined) {
        params.type = typeId;
      }

      const viewed = await this.viewedByRecency(`/library/sections/${library.key}/all`, params, limit);

      const historyItems = viewed.rows.map((item) => ({
        ratingKey: item.ratingKey,
        title: item.title,
        type: item.type,
        ...showContext(item),
        year: item.year,
        lastViewedAt: item.lastViewedAt,
        viewCount: item.viewCount,
        duration: item.duration,
        viewOffset: item.viewOffset || 0,
        library: library.title,
        // Judged here, from the raw item: shows and seasons need their leaf counts.
        completed:
          isFullyWatched(item) &&
          isContentCompleted(item.duration as number | undefined, item.viewOffset as number | undefined, item.viewCount as number | undefined),
        progress: progressPercent(item),
      }));

      allViewedItems.push(...historyItems);
      return viewed.scanCapped;
    });

    allViewedItems.sort((a, b) => ((b.lastViewedAt as number) || 0) - ((a.lastViewedAt as number) || 0));
    allViewedItems = allViewedItems.slice(0, limit);

    return jsonResponse({
      ...(scanCapped && { scanCapped: true }),
      // Already shaped (incl. showContext, completed and progress) by the historyItems map above.
      watchHistory: allViewedItems,
      totalSessions: allViewedItems.length,
      note: "Generated from library metadata (fallback method)",
    });
  }

  private async getFullyWatchedFromLibraries(
    libraryKey: string | undefined,
    mediaType: string,
    limit: number
  ): Promise<MCPResponse> {
    let allWatchedItems: Record<string, unknown>[] = [];
    const typeId = mediaType !== "all" ? this.client.getPlexTypeId(mediaType) : undefined;

    const scanCapped = await this.scanLibraries(async (library) => {
      // Ranked by plays, as the merge below is, so one library's first `limit` rows hold
      // every row of its own that can reach the merged top `limit`. Unwatched rows sort last.
      const params: Record<string, string | number> = {
        ...firstPage(Math.max(1, limit)),
        sort: "viewCount:desc",
      };
      if (typeId !== undefined) {
        params.type = typeId;
      }

      const contentData = await this.client.makeRequest(`/library/sections/${library.key}/all`, params);
      const container = contentData as { MediaContainer?: { Metadata?: Record<string, unknown>[] } };
      const content = container.MediaContainer?.Metadata || [];

      const watchedContent = content.filter(
        (item) => (item.viewCount as number) > 0
      );
      allWatchedItems.push(...watchedContent);
    }, libraryKey);

    allWatchedItems.sort((a, b) => ((b.viewCount as number) || 0) - ((a.viewCount as number) || 0));
    allWatchedItems = allWatchedItems.slice(0, limit);

    return jsonResponse({
      ...(scanCapped && { scanCapped: true }),
      fullyWatched: allWatchedItems.map((item) => ({
        ratingKey: item.ratingKey,
        title: item.title,
        type: item.type,
        ...showContext(item),
        year: item.year,
        viewCount: item.viewCount,
        lastViewedAt: item.lastViewedAt,
        duration: item.duration,
        rating: item.rating,
        summary: truncate((item.summary as string) || "", SUMMARY_PREVIEW_LENGTH),
      })),
      totalCount: allWatchedItems.length,
      note: "Retrieved using fallback method - showing items with any view count",
    });
  }

  private async getBasicStats(timeRange: number, statType: string, historyError?: string): Promise<MCPResponse> {
    const librariesData = await this.client.makeRequest("/library/sections");
    const libContainer = librariesData as { MediaContainer?: { Directory?: Record<string, unknown>[] } };
    const libraries = libContainer.MediaContainer?.Directory || [];

    return jsonResponse({
      message: "Detailed statistics not available, showing library overview",
      ...(historyError !== undefined && { historyError }),
      libraries: libraries.map((lib) => ({
        title: lib.title,
        type: lib.type,
        count: lib.count,
        scannedAt: lib.scannedAt,
      })),
    });
  }

  private calculatePlayStats(sessions: Record<string, unknown>[]) {
    const playsByDay: Record<string, number> = {};
    const playsByType: Record<string, number> = {};

    sessions.forEach((session) => {
      const date = new Date((session.viewedAt as number) * 1000).toISOString().split("T")[0];
      playsByDay[date] = (playsByDay[date] || 0) + 1;
      playsByType[session.type as string] = (playsByType[session.type as string] || 0) + 1;
    });

    return {
      totalPlays: sessions.length,
      playsByDay,
      playsByType,
      averagePlaysPerDay: sessions.length / Object.keys(playsByDay).length || 0,
    };
  }

  private calculateDurationStats(sessions: Record<string, unknown>[]) {
    let totalDuration = 0;
    const durationByType: Record<string, number> = {};

    sessions.forEach((session) => {
      const duration = (session.duration as number) || 0;
      totalDuration += duration;
      durationByType[session.type as string] = (durationByType[session.type as string] || 0) + duration;
    });

    return {
      totalDuration,
      totalDurationHours: Math.round(totalDuration / 3600000),
      durationByType,
      averageSessionDuration: sessions.length > 0 ? totalDuration / sessions.length : 0,
    };
  }

  private calculateUserStats(sessions: Record<string, unknown>[]) {
    const userCounts: Record<string, number> = {};
    const userDuration: Record<string, number> = {};

    sessions.forEach((session) => {
      const user = (session.User as { title?: string } | undefined)?.title || "Unknown";
      userCounts[user] = (userCounts[user] || 0) + 1;
      userDuration[user] = (userDuration[user] || 0) + ((session.duration as number) || 0);
    });

    return {
      uniqueUsers: Object.keys(userCounts).length,
      userPlayCounts: userCounts,
      userWatchTime: userDuration,
      topUsers: Object.entries(userCounts)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 10),
    };
  }

  private calculateLibraryStats(sessions: Record<string, unknown>[]) {
    const libraryCounts: Record<string, number> = {};

    sessions.forEach((session) => {
      const library = (session.librarySectionTitle as string) || "Unknown";
      libraryCounts[library] = (libraryCounts[library] || 0) + 1;
    });

    return {
      libraryPlayCounts: libraryCounts,
      topLibraries: Object.entries(libraryCounts)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 10),
    };
  }

  private calculatePlatformStats(sessions: Record<string, unknown>[]) {
    const platformCounts: Record<string, number> = {};

    sessions.forEach((session) => {
      const platform = (session.Player as { platform?: string } | undefined)?.platform || "Unknown";
      platformCounts[platform] = (platformCounts[platform] || 0) + 1;
    });

    return {
      platformPlayCounts: platformCounts,
      topPlatforms: Object.entries(platformCounts)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 10),
    };
  }

  // ──── Recommendations ────

  async getRecommendations(
    libraryKey: string,
    limit: number = DEFAULT_LIMITS.recommendations,
    userId?: string,
    qualityBias: number = 1.0,
    traktWatchedTitles?: Set<string>,
  ): Promise<MCPResponse> {
    // Plex reports watch state for the token's account, so read the library as the user.
    const client = userId === undefined ? this.client : await this.clientForAccount(userId);
    const allMovies = await client.getLibraryMoviesWithMeta(libraryKey);

    // Merge Plex and Trakt watched data — Trakt catches off-Plex watches
    const isWatched = (m: LibraryMovieRecord): boolean => {
      if (m.viewCount > 0) return true;
      if (traktWatchedTitles && m.year) {
        return traktWatchedTitles.has(`${m.title.toLowerCase()}|${m.year}`);
      }
      return false;
    };

    const watched = allMovies.filter(isWatched);
    const unwatched = allMovies.filter((m) => !isWatched(m));
    const traktOnlyCount = traktWatchedTitles
      ? watched.filter((m) => m.viewCount === 0).length
      : 0;

    if (watched.length < MIN_WATCHED_FOR_RECOMMENDATIONS) {
      return jsonResponse({
        success: false,
        watchedCount: watched.length,
        message: `Not enough watch history to generate recommendations (watched: ${watched.length}). Watch at least ${MIN_WATCHED_FOR_RECOMMENDATIONS} movies first.`,
      });
    }

    if (unwatched.length === 0) {
      return jsonResponse({
        success: false,
        watchedCount: watched.length,
        message: "You've watched every movie in this library!",
      });
    }

    const profile = this.buildTasteProfile(watched);

    const scored = unwatched
      .map((movie) => this.scoreMovie(movie, profile, qualityBias))
      .sort((a, b) => b.score - a.score);

    const diverse = this.applyDiversityPenalty(scored, limit);

    const topGenres = [...profile.genreScores.entries()]
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([g]) => g);
    const topDirectors = [...profile.directorCounts.entries()]
      .sort(([, a], [, b]) => b - a)
      .slice(0, 3)
      .map(([d]) => d);
    const topActors = [...profile.actorCounts.entries()]
      .sort(([, a], [, b]) => b - a)
      .slice(0, 3)
      .map(([a]) => a);

    return jsonResponse({
      success: true,
      libraryKey,
      watchedCount: watched.length,
      unwatchedCount: unwatched.length,
      traktExtraWatched: traktOnlyCount > 0 ? traktOnlyCount : undefined,
      userId: userId || "server_owner",
      tasteProfile: {
        topGenres,
        topDirectors,
        topActors,
        avgRating: Math.round(profile.weightedAvgRating * 10) / 10,
      },
      traktEnhanced: qualityBias !== 1.0 || traktOnlyCount > 0,
      recommendations: diverse.slice(0, limit).map((m) => ({
        ratingKey: m.ratingKey,
        title: m.title,
        year: m.year,
        genres: m.genres,
        rating: m.rating,
        score: parseFloat(m.score.toFixed(3)),
        reasons: m.reasons,
      })),
    });
  }

  private buildTasteProfile(watched: LibraryMovieRecord[]): TasteProfile {
    const genreScores = new Map<string, number>();
    const directorCounts = new Map<string, number>();
    const actorCounts = new Map<string, number>();
    const now = Date.now() / 1000;
    let ratingSum = 0;
    let ratingWeight = 0;
    const years: number[] = [];

    for (const movie of watched) {
      const daysSince = movie.lastViewedAt ? (now - movie.lastViewedAt) / 86400 : 365;
      const recencyWeight = Math.exp(-Math.LN2 * daysSince / RECENCY_HALF_LIFE_DAYS);
      const viewWeight = Math.log1p(movie.viewCount);
      const itemWeight = recencyWeight * viewWeight;

      for (const genre of movie.genres) {
        genreScores.set(genre, (genreScores.get(genre) || 0) + itemWeight);
      }
      for (const director of movie.directors) {
        directorCounts.set(director, (directorCounts.get(director) || 0) + 1);
      }
      for (const actor of movie.actors) {
        actorCounts.set(actor, (actorCounts.get(actor) || 0) + 1);
      }
      if (movie.rating !== undefined) {
        ratingSum += movie.rating * itemWeight;
        ratingWeight += itemWeight;
      }
      if (movie.year) years.push(movie.year);
    }

    // Normalize genre scores to 0–1
    const maxGenre = Math.max(...genreScores.values(), 1);
    for (const [g, v] of genreScores) genreScores.set(g, v / maxGenre);

    const weightedAvgRating = ratingWeight > 0 ? ratingSum / ratingWeight : 5;
    const yearMean = years.length > 0 ? years.reduce((a, b) => a + b, 0) / years.length : 2000;
    const yearStdDev = years.length > 1
      ? Math.sqrt(years.reduce((sum, y) => sum + (y - yearMean) ** 2, 0) / years.length)
      : 20;

    return { genreScores, directorCounts, actorCounts, weightedAvgRating, yearMean, yearStdDev };
  }

  private scoreMovie(
    movie: LibraryMovieRecord,
    profile: TasteProfile,
    qualityBias: number,
  ): LibraryMovieRecord & { score: number; reasons: string[] } {
    const reasons: string[] = [];

    // Genre match: average across genres to prevent single-genre dominance
    let genreScore = 0;
    for (const genre of movie.genres) {
      const gs = profile.genreScores.get(genre) || 0;
      if (gs > 0.3) reasons.push(`You love ${genre}`);
      genreScore += gs;
    }
    // Normalize: divide by genre count to avoid multi-genre penalty
    genreScore = movie.genres.length > 0 ? (genreScore / movie.genres.length) * 0.8 + 0.2 : 0.2;

    // Rating bonus: normalize to 0–1 range (accounting for qualityBias)
    const ratingScore = movie.rating !== undefined ? Math.min((movie.rating / 10) * qualityBias, 1.0) : 0.5;
    if (movie.rating !== undefined && movie.rating >= 7) {
      reasons.push(`Highly rated (${movie.rating}/10)`);
    }

    // Director match: cap at 1.0 for single strong match
    let directorScore = 0;
    for (const director of movie.directors) {
      const count = profile.directorCounts.get(director) || 0;
      if (count > 0) {
        directorScore = Math.min(count / 3, 1.0);
        reasons.push(`Director: ${director} (watched ${count} films)`);
        break;
      }
    }

    // Actor match: normalized to 0–1
    let actorScore = 0;
    const topActors = [...profile.actorCounts.entries()]
      .sort(([, a], [, b]) => b - a)
      .slice(0, TASTE_TOP_ACTORS);
    for (const actor of movie.actors) {
      const entry = topActors.find(([a]) => a === actor);
      if (entry) {
        actorScore = Math.min(entry[1] / 5, 1.0);
        reasons.push(`Cast: ${actor} (in ${entry[1]} of your watched films)`);
        break;
      }
    }

    // Era match: normalized to 0–1
    let eraScore = 0.5;
    if (movie.year && profile.yearStdDev > 0) {
      eraScore = Math.exp(-((movie.year - profile.yearMean) ** 2) / (2 * profile.yearStdDev ** 2));
    }

    // Weighted sum: all components now normalized to 0–1 range
    const score =
      genreScore * 0.40 +
      ratingScore * 0.30 +
      directorScore * 0.15 +
      actorScore * 0.10 +
      eraScore * 0.05;

    return { ...movie, score, reasons: [...new Set(reasons)].slice(0, 4) };
  }

  private applyDiversityPenalty(
    scored: Array<LibraryMovieRecord & { score: number; reasons: string[] }>,
    limit: number,
  ): Array<LibraryMovieRecord & { score: number; reasons: string[] }> {
    const candidates = scored.slice(0, limit * 3);
    const genreCounts = new Map<string, number>();
    const result: typeof candidates = [];

    for (const movie of candidates) {
      const topGenre = movie.genres[0] || "Unknown";
      const count = genreCounts.get(topGenre) || 0;
      const penalty = count >= 2 ? 0.15 * (count - 1) : 0;
      const adjustedScore = movie.score - penalty;
      genreCounts.set(topGenre, count + 1);
      result.push({ ...movie, score: adjustedScore });
    }

    return result.sort((a, b) => b.score - a.score);
  }
}
