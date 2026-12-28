/**
 * Tool Registry — eliminates switch statements for tool dispatch.
 */

import {
  DEFAULT_NEGOTIATED_PROTOCOL_VERSION,
  ErrorCode,
  McpError,
  type RequestInfo,
} from "@modelcontextprotocol/sdk/types.js";
import { PlexTools } from "./tools.js";
import { MCPResponse } from "./types.js";
import { DEFAULT_LIMITS, isMutativeOpsEnabled, PLEX_MUTATIVE_OPS_ENV_VAR, PLEX_OWNER_ACCOUNT_ID } from "./constants.js";

/**
 * A call's signal aborts on client cancellation or transport closure. Over HTTP,
 * disconnecting a POST cancels its outstanding calls. Ending a session through
 * DELETE, idle expiry or shutdown cancels all of its calls.
 */
type ToolHandler = (args: Record<string, unknown>, signal?: AbortSignal) => Promise<MCPResponse>;
type TraktStatsProvider = {
  /** Trakt is configured and holds tokens (from its token file or the environment). */
  hasTraktSignIn(): boolean;
  traktGetUserStats(): Promise<Record<string, unknown>>;
  getWatchedMovieTitles(): Promise<Array<{ title: string; year: number; plays: number }> | null>;
};

type ToolRegistryOptions = {
  includeMutative?: boolean;
  traktFunctions?: TraktStatsProvider;
};

/** The first protocol version with resource_link content. */
export const RESOURCE_LINK_PROTOCOL_VERSION = "2025-06-18";

/**
 * The protocol version a tool call runs under. Over HTTP, clients on 2025-06-18 and
 * later send it with every request; a request without it means 2025-03-26, as the spec
 * says. Over stdio there are no headers, and no tool returns links there.
 */
export function protocolVersionOf(requestInfo: Pick<RequestInfo, "headers"> | undefined): string {
  const header = requestInfo?.headers["mcp-protocol-version"];
  return typeof header === "string" ? header : DEFAULT_NEGOTIATED_PROTOCOL_VERSION;
}

/**
 * Moves a response's resource links into `content`, where MCP clients look for them.
 * A client on an older protocol rejects the whole result over a resource_link block,
 * so it gets none; the result's text still names the resource for resources/read.
 */
export function toWireResponse({ resourceLinks = [], ...response }: MCPResponse, protocolVersion: string) {
  // Protocol versions are dates (YYYY-MM-DD), so they compare as strings.
  if (protocolVersion < RESOURCE_LINK_PROTOCOL_VERSION) return response;
  return { ...response, content: [...response.content, ...resourceLinks] };
}

/**
 * A call's userId as the tools compare it: a string, or undefined for no user. Nothing
 * checks a call against its schema, so the ID can arrive as a number, which
 * get_user_stats shows it as, and an empty or null one means it was left out.
 */
function optionalUserId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  throw new McpError(ErrorCode.InvalidParams, "userId must be a Plex account ID, such as \"1\"");
}

// Helper: wrap a handler to check mutative ops are enabled at runtime
function guardMutativeOp(handler: ToolHandler): ToolHandler {
  return async (args: Record<string, unknown>, signal?: AbortSignal) => {
    if (!isMutativeOpsEnabled()) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Mutative operations are disabled. Enable with ${PLEX_MUTATIVE_OPS_ENV_VAR}=true`
      );
    }
    return handler(args, signal);
  };
}

export class ToolRegistry {
  private handlers = new Map<string, ToolHandler>();

  register(name: string, handler: ToolHandler): void {
    this.handlers.set(name, handler);
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  async handle(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<MCPResponse> {
    const handler = this.handlers.get(name);
    if (!handler) {
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }
    return handler(args, signal);
  }
}

/**
 * Runs a tool call on the first registry that has the tool and returns the result as
 * it goes to the client. The last registry reports a name that no registry has. Every
 * result passes through toWireResponse, so no registry can send internal fields.
 */
export async function dispatchToolCall(
  registries: readonly ToolRegistry[],
  name: string,
  args: Record<string, unknown>,
  protocolVersion: string,
  signal?: AbortSignal
) {
  const registry = registries.find((candidate) => candidate.has(name)) ?? registries[registries.length - 1];
  return toWireResponse(await registry.handle(name, args, signal), protocolVersion);
}

/** Pre-registers Plex tools; mutative tools are optional */
export function createPlexToolRegistry(tools: PlexTools, options: ToolRegistryOptions = {}): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register("get_libraries", () => tools.getLibraries());

  registry.register("get_library_items", (args) =>
    tools.getLibraryItems(
      args.libraryKey as string,
      args.type as string | undefined,
      (args.limit as number) || DEFAULT_LIMITS.libraryItems,
      (args.offset as number) || 0,
      args.sort as string | undefined
    )
  );

  registry.register("export_library", (args, signal) =>
    tools.exportLibrary(
      args.libraryKey as string,
      args.type as string | undefined,
      args.outputPath as string | undefined,
      (args.pageSize as number) || DEFAULT_LIMITS.exportPageSize,
      signal
    )
  );

  registry.register("search_media", (args) =>
    tools.searchMedia(
      args.query as string,
      args.type as string | undefined,
      args.libraryKey as string | undefined,
      (args.limit as number) || DEFAULT_LIMITS.searchMedia,
      (args.offset as number) || 0
    )
  );

  registry.register("get_recently_added", (args) =>
    tools.getRecentlyAdded(
      (args.limit as number) || DEFAULT_LIMITS.recentlyAdded,
      args.type as string | undefined,
      args.libraryKey as string | undefined
    )
  );

  registry.register("get_on_deck", () => tools.getOnDeck());

  registry.register("get_media_details", (args) =>
    tools.getMediaDetails(args.ratingKey as string)
  );

  registry.register("get_rated_items", (args) =>
    tools.getRatedItems(
      args.libraryKey as string | undefined,
      args.type as string | undefined,
      (args.limit as number) || DEFAULT_LIMITS.ratedItems
    )
  );

  registry.register("get_editable_fields", (args) =>
    tools.getEditableFields(args.ratingKey as string)
  );

  registry.register("get_playlist_items", (args) =>
    tools.getPlaylistItems(args.playlistId as string)
  );

  registry.register("get_playlists", () => tools.getPlaylists());

  registry.register("get_watchlist", () => tools.getWatchlist());

  registry.register("get_active_sessions", () => tools.getActiveSessions());

  registry.register("get_recently_watched", (args) =>
    tools.getRecentlyWatched(
      (args.limit as number) || DEFAULT_LIMITS.recentlyWatched,
      (args.mediaType as string) || "all"
    )
  );

  registry.register("get_watch_history", (args) =>
    tools.getWatchHistory(
      (args.limit as number) || DEFAULT_LIMITS.watchHistory,
      optionalUserId(args.userId),
      (args.mediaType as string) || "all"
    )
  );

  registry.register("get_fully_watched", (args) =>
    tools.getFullyWatched(
      args.libraryKey as string | undefined,
      (args.mediaType as string) || "all",
      (args.limit as number) || DEFAULT_LIMITS.fullyWatched
    )
  );

  registry.register("get_watch_stats", (args) =>
    tools.getWatchStats((args.timeRange as number) || 30, (args.statType as string) || "plays")
  );

  registry.register("get_user_stats", (args) =>
    tools.getUserStats((args.timeRange as number) || 30)
  );

  registry.register("get_library_stats", (args) =>
    tools.getLibraryStats(args.libraryKey as string | undefined)
  );

  registry.register("get_popular_content", (args) =>
    tools.getPopularContent(
      (args.timeRange as number) || 30,
      (args.metric as string) || "plays",
      (args.mediaType as string) || "all",
      (args.limit as number) || DEFAULT_LIMITS.popularContent
    )
  );

  registry.register("get_recommendations", async (args) => {
    let qualityBias = 1.0;
    let traktWatchedTitles: Set<string> | undefined;
    const userId = optionalUserId(args.userId);
    // The configured Trakt account is taken to be the server owner's, so another user's
    // recommendations must not inherit its ratings or watched movies.
    const forOwner = userId === undefined || userId === PLEX_OWNER_ACCOUNT_ID;

    // Signed in means "holds tokens", wherever they came from: after a device sign-in
    // they live only in the token file, never in TRAKT_ACCESS_TOKEN.
    if (forOwner && options.traktFunctions?.hasTraktSignIn()) {
      try {
        // Fetch Trakt rating distribution for quality bias
        const statsResult = await options.traktFunctions.traktGetUserStats();
        const stats = statsResult?.stats as Record<string, unknown> | undefined;
        const traktStats = stats?.traktStats as Record<string, unknown> | undefined;
        const ratings = traktStats?.ratings as { distribution?: Record<string, number> } | undefined;
        const dist = ratings?.distribution;
        if (dist) {
          const totalRatings = Object.values(dist).reduce((a, b) => a + b, 0);
          if (totalRatings > 0) {
            const weightedSum = Object.entries(dist).reduce(
              (sum, [rating, count]) => sum + Number(rating) * count, 0
            );
            const avgRating = weightedSum / totalRatings;
            qualityBias = avgRating < 6 ? 1.2 : avgRating > 8 ? 0.85 : 1.0;
          }
        }

        // Fetch all Trakt watched movies to supplement Plex watch history
        const watchedMovies = await options.traktFunctions.getWatchedMovieTitles();
        if (watchedMovies) {
          traktWatchedTitles = new Set(
            watchedMovies.map((m) => `${m.title.toLowerCase()}|${m.year}`)
          );
        }
      } catch {
        // Trakt unavailable — silently use default
      }
    }

    return tools.getRecommendations(
      args.libraryKey as string,
      (args.limit as number) || DEFAULT_LIMITS.recommendations,
      userId,
      qualityBias,
      traktWatchedTitles
    );
  });

  // Always register mutative tools, but guard them at runtime
  registry.register("update_metadata", guardMutativeOp((args) =>
    tools.updateMetadata({
      ratingKey: args.ratingKey as string,
      title: args.title as string | undefined,
      sortTitle: args.sortTitle as string | undefined,
      originalTitle: args.originalTitle as string | undefined,
      summary: args.summary as string | undefined,
      year: args.year as number | undefined,
      contentRating: args.contentRating as string | undefined,
      rating: args.rating as number | undefined,
      tagline: args.tagline as string | undefined,
      studio: args.studio as string | undefined,
      genres: args.genres as unknown[] | undefined,
      collections: args.collections as unknown[] | undefined,
      roles: args.roles as unknown[] | undefined,
      directors: args.directors as unknown[] | undefined,
    })
  ));

  registry.register("update_metadata_from_json", guardMutativeOp((args) =>
    tools.updateMetadataFromJson(
      args.ratingKey as string,
      args.metadata as Record<string, unknown>,
      (args.setPosterFromUrl as boolean) || false
    )
  ));

  registry.register("create_playlist", guardMutativeOp((args) =>
    tools.createPlaylist(args.title as string, args.type as string, {
      ratingKeys: args.ratingKeys as string[] | undefined,
      smart: args.smart as boolean | undefined,
      librarySectionId: args.librarySectionId as string | undefined,
      libtype: args.libtype as string | undefined,
      smartFilter: args.smartFilter as string | undefined,
    })
  ));

  registry.register("add_to_playlist", guardMutativeOp((args) =>
    tools.addToPlaylist(args.playlistId as string, args.ratingKey as string)
  ));

  registry.register("remove_from_playlist", guardMutativeOp((args) =>
    tools.removeFromPlaylist(args.playlistId as string, args.playlistItemId as string)
  ));

  registry.register("clear_playlist", guardMutativeOp((args) =>
    tools.clearPlaylist(args.playlistId as string, (args.confirm as boolean) || false)
  ));

  registry.register("delete_playlist", guardMutativeOp((args) =>
    tools.deletePlaylist(args.playlistId as string)
  ));

  registry.register("add_to_watchlist", guardMutativeOp((args) =>
    tools.addToWatchlist(args)
  ));

  registry.register("remove_from_watchlist", guardMutativeOp((args) =>
    tools.removeFromWatchlist({
      ratingKey: args.ratingKey as string | undefined,
      plexGuid: args.plexGuid as string | undefined,
    })
  ));

  registry.register("mark_watched", guardMutativeOp((args) =>
    tools.markWatched(args.ratingKey as string)
  ));

  registry.register("mark_unwatched", guardMutativeOp((args) =>
    tools.markUnwatched(args.ratingKey as string)
  ));

  registry.register("rate_media", guardMutativeOp((args) =>
    tools.rateMedia(args.ratingKey as string, args.rating as number)
  ));

  return registry;
}
