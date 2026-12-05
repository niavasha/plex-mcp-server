import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlexClient } from "../plex/client.js";
import { createPlexToolRegistry } from "../plex/tool-registry.js";
import { PLEX_TOOL_SCHEMAS } from "../plex/tool-schemas.js";
import { PlexTools } from "../plex/tools.js";
import { DEFAULT_LIMITS, PLEX_CONTAINER_SIZE } from "../plex/constants.js";

// The per-library tools merge each library's rows, sort them and keep the top `limit`.
// Now that Plex honours the size (#219), that is only the true top `limit` if every library
// can contribute `limit` rows that survive the tool's own filter, sorted on the merge's key.

type Row = Record<string, unknown>;
type Params = Record<string, string | number>;

const parse = (response: { content: Array<{ text: string }> }) => JSON.parse(response.content[0].text);

const RECENT_NOTE = "Retrieved from library metadata";
const HISTORY_NOTE = "Generated from library metadata (fallback method)";
const FULLY_NOTE = "Retrieved using fallback method - showing items with any view count";

let client: PlexClient;
let tools: PlexTools;
let errorSpy: ReturnType<typeof vi.spyOn>;

/**
 * Libraries keyed by section id. History, /library/all and the primary fully-watched query
 * (which sends `unwatched`) are down, so every tool takes its per-library path. Each library
 * honours `sort` (`field:desc`), X-Plex-Container-Start and -Size.
 */
function libraryServer(rows: Record<string, Row[]>) {
  const directory = Object.keys(rows).map((key) => ({ key, title: `Library ${key}` }));
  return async (path: string, params: Params = {}) => {
    if (path === "/library/sections") return { MediaContainer: { Directory: directory } };
    const match = /^\/library\/sections\/(\d+)\/all$/.exec(path);
    if (!match || params.unwatched !== undefined) throw new Error("unavailable");
    const field = String(params.sort ?? "").split(":")[0];
    const sorted = [...(rows[match[1]] ?? [])].sort(
      (a, b) => ((b[field] as number) || 0) - ((a[field] as number) || 0)
    );
    const start = Number(params["X-Plex-Container-Start"] ?? 0);
    const size = Number(params["X-Plex-Container-Size"] ?? sorted.length);
    return { MediaContainer: { totalSize: sorted.length, Metadata: sorted.slice(start, start + size) } };
  };
}

/**
 * `count` viewed movies in library `lib`. lastViewedAt counts down from `newest` and
 * viewCount from `plays`, so no two rows tie on either sort key.
 */
function viewed(lib: string, count: number, newest: number, plays: number): Row[] {
  return Array.from({ length: count }, (_, n) => ({
    ratingKey: `${lib}-${n}`,
    title: `${lib}-${n}`,
    type: "movie",
    lastViewedAt: newest - n,
    viewCount: plays - n,
    duration: 1000,
  }));
}

/** Started but never finished: viewed recently, no completed view. */
function inProgress(lib: string, count: number, newest: number): Row[] {
  return Array.from({ length: count }, (_, n) => ({
    ratingKey: `${lib}-p${n}`,
    title: `${lib}-p${n}`,
    type: "movie",
    lastViewedAt: newest - n,
    viewCount: 0,
    viewOffset: 500,
    duration: 1000,
  }));
}

const LIMIT = 20;
const keysOf = (items: Row[]) => items.map((item) => item.ratingKey);
const topOf = (lib: string, count: number) => Array.from({ length: count }, (_, n) => `${lib}-${n}`);

// Library 1 holds every one of the 20 most recent and the 20 most played views.
const skewed = () => ({
  "1": viewed("1", 25, 3_000_000, 900),
  "2": viewed("2", 25, 2_000_000, 600),
  "3": viewed("3", 25, 1_000_000, 300),
});

const serve = (rows: Record<string, Row[]>) => vi.spyOn(client, "makeRequest").mockImplementation(libraryServer(rows));

beforeEach(() => {
  client = new PlexClient({ baseUrl: "http://localhost:32400", token: "test-token" });
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  tools = new PlexTools(client);
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe("per-library fallbacks return the true top N when one library holds all of it", () => {
  it("getRecentlyWatched", async () => {
    serve(skewed());

    const result = parse(await tools.getRecentlyWatched(LIMIT));

    expect(result.note).toBe(RECENT_NOTE);
    expect(keysOf(result.recentlyWatched)).toEqual(topOf("1", LIMIT));
  });

  it("getWatchHistory", async () => {
    serve(skewed());

    const result = parse(await tools.getWatchHistory(LIMIT));

    expect(result.note).toBe(HISTORY_NOTE);
    expect(keysOf(result.watchHistory)).toEqual(topOf("1", LIMIT));
  });

  it("getFullyWatched", async () => {
    serve(skewed());

    const result = parse(await tools.getFullyWatched(undefined, "all", LIMIT));

    expect(result.note).toBe(FULLY_NOTE);
    expect(keysOf(result.fullyWatched)).toEqual(topOf("1", LIMIT));
  });

  it("getFullyWatched with libraryKey asks that one library for the whole limit", async () => {
    serve(skewed());

    const result = parse(await tools.getFullyWatched("1", "all", LIMIT));

    expect(result.note).toBe(FULLY_NOTE);
    expect(keysOf(result.fullyWatched)).toEqual(topOf("1", LIMIT));
  });

  it("getPopularContent by plays (guard: already green)", async () => {
    serve(skewed());

    const result = parse(await tools.getPopularContent(30, "plays", "all", LIMIT));

    expect(keysOf(result.popularContent)).toEqual(topOf("1", LIMIT));
  });
});

describe("items the filter drops do not take the place of ones it keeps", () => {
  // Five in-progress items are the most recently viewed in library 1, ahead of its 25 views.
  const crowded = () => ({
    "1": [...inProgress("1", 5, 4_000_000), ...viewed("1", 25, 3_000_000, 900)],
    "2": viewed("2", 25, 2_000_000, 600),
    "3": viewed("3", 25, 1_000_000, 300),
  });

  it("getRecentlyWatched", async () => {
    serve(crowded());

    const result = parse(await tools.getRecentlyWatched(LIMIT));

    expect(result.note).toBe(RECENT_NOTE);
    expect(keysOf(result.recentlyWatched)).toEqual(topOf("1", LIMIT));
  });

  it("getWatchHistory", async () => {
    serve(crowded());

    const result = parse(await tools.getWatchHistory(LIMIT));

    expect(result.note).toBe(HISTORY_NOTE);
    expect(keysOf(result.watchHistory)).toEqual(topOf("1", LIMIT));
  });

  it("getPopularContent by recency, above one Plex page", async () => {
    const want = PLEX_CONTAINER_SIZE + 5;
    serve({ "1": [...inProgress("1", 5, 9_000_000), ...viewed("1", want + 10, 5_000_000, 5_000)] });

    const result = parse(await tools.getPopularContent(30, "recent", "all", want));

    expect(keysOf(result.popularContent)).toEqual(topOf("1", want));
  });
});

describe("more in-progress items than the limit ahead of the views", () => {
  // 150 in-progress items are the most recent in library 1: more than the limit, and more than
  // the first page of 100 rows, so the views are only reached by paging on.
  const crowded = () => ({
    "1": [...inProgress("1", 150, 4_000_000), ...viewed("1", 25, 3_000_000, 900)],
    "2": viewed("2", 25, 2_000_000, 600),
  });

  it("getRecentlyWatched", async () => {
    serve(crowded());

    const result = parse(await tools.getRecentlyWatched(LIMIT));

    expect(keysOf(result.recentlyWatched)).toEqual(topOf("1", LIMIT));
    expect(result.scanCapped).toBeUndefined();
  });

  it("getWatchHistory", async () => {
    serve(crowded());

    const result = parse(await tools.getWatchHistory(LIMIT));

    expect(keysOf(result.watchHistory)).toEqual(topOf("1", LIMIT));
    expect(result.scanCapped).toBeUndefined();
  });

  it("getPopularContent by recency", async () => {
    serve(crowded());

    const result = parse(await tools.getPopularContent(30, "recent", "all", LIMIT));

    expect(keysOf(result.popularContent)).toEqual(topOf("1", LIMIT));
    expect(result.scanCapped).toBeUndefined();
  });

  it("stops at the first never-viewed item, not at the end of the library", async () => {
    // 150 in progress, 10 views, then 5,000 never viewed: fewer views than the limit.
    const spy = serve({
      "1": [
        ...inProgress("1", 150, 4_000_000),
        ...viewed("1", 10, 3_000_000, 900),
        ...Array.from({ length: 5_000 }, (_, n) => ({ ratingKey: `1-u${n}`, type: "movie", viewCount: 0 })),
      ],
    });

    const result = parse(await tools.getRecentlyWatched(LIMIT));

    expect(keysOf(result.recentlyWatched)).toEqual(topOf("1", 10));
    expect(result.scanCapped).toBeUndefined();
    const libraryRequests = spy.mock.calls.filter((call: unknown[]) => /^\/library\/sections\/\d+\/all$/.test(call[0] as string));
    expect(libraryRequests).toHaveLength(2);
  });

  it("reports scanCapped when the paging cap is reached before enough views", async () => {
    // 6,000 in-progress rows: more than the 50 pages of 100 the walk is allowed.
    serve({ "1": [...inProgress("1", 6_000, 9_000_000), ...viewed("1", 25, 3_000_000, 900)] });

    const result = parse(await tools.getRecentlyWatched(LIMIT));

    expect(result.recentlyWatched).toEqual([]);
    expect(result.scanCapped).toBe(true);
  });
});

describe("a later page of one library fails", () => {
  // 90 in-progress items fill most of the first page of 100, so library 1 keeps only 10 views
  // from it and needs a second request, which fails. Library 2 is older and healthy.
  const crowdedLibrary = () => ({
    "1": [...inProgress("1", 90, 4_000_000), ...viewed("1", 60, 3_000_000, 900)],
    "2": viewed("2", 25, 2_000_000, 600),
  });

  /** Library 1 answers its first page and then goes down. */
  const serveWithLibraryOneDownAfterFirstPage = (rows: Record<string, Row[]>) => {
    const healthy = libraryServer(rows);
    return vi.spyOn(client, "makeRequest").mockImplementation(async (path: string, params: Params = {}) => {
      if (path === "/library/sections/1/all" && Number(params["X-Plex-Container-Start"] ?? 0) > 0) {
        throw new Error("timeout");
      }
      return healthy(path, params);
    });
  };

  const fromLibraryOne = (items: Row[]) => items.filter((item) => String(item.ratingKey).startsWith("1-"));

  it("getRecentlyWatched keeps the rows already read and reports scanCapped", async () => {
    serveWithLibraryOneDownAfterFirstPage(crowdedLibrary());

    const result = parse(await tools.getRecentlyWatched(LIMIT));

    expect(keysOf(fromLibraryOne(result.recentlyWatched))).toEqual(topOf("1", 10));
    expect(result.recentlyWatched).toHaveLength(LIMIT);
    expect(result.scanCapped).toBe(true);
  });

  it("getWatchHistory keeps the rows already read and reports scanCapped", async () => {
    serveWithLibraryOneDownAfterFirstPage(crowdedLibrary());

    const result = parse(await tools.getWatchHistory(LIMIT));

    expect(keysOf(fromLibraryOne(result.watchHistory))).toEqual(topOf("1", 10));
    expect(result.scanCapped).toBe(true);
  });

  it("getPopularContent by recency keeps the rows already read and reports scanCapped", async () => {
    serveWithLibraryOneDownAfterFirstPage(crowdedLibrary());

    const result = parse(await tools.getPopularContent(30, "recent", "all", LIMIT));

    expect(keysOf(fromLibraryOne(result.popularContent))).toEqual(topOf("1", 10));
    expect(result.scanCapped).toBe(true);
  });
});

describe("a missing first page in a per-library scan", () => {
  function failLibraryReads(failed: string[], rows = viewed("2", 2, 2_000_000, 600)) {
    const healthy = libraryServer({ "1": [], "2": rows });
    return vi.spyOn(client, "makeRequest").mockImplementation(async (path, params = {}) => {
      if (failed.some((key) => path === `/library/sections/${key}/all`)) throw new Error("library timeout");
      return healthy(path, params);
    });
  }

  describe.each([
    { tool: "get_recently_watched", args: {}, field: "recentlyWatched" },
    { tool: "get_watch_history", args: {}, field: "watchHistory" },
    { tool: "get_fully_watched", args: {}, field: "fullyWatched" },
    { tool: "get_popular_content", args: { metric: "recent" }, field: "popularContent" },
    { tool: "get_popular_content", args: { metric: "plays" }, field: "popularContent" },
  ])("$tool $args", ({ tool, args, field }) => {
    const run = () => createPlexToolRegistry(tools).handle(tool, args);

    it("logs the failed library and reports the available rows as partial", async () => {
      failLibraryReads(["1"]);
      const result = parse(await run());
      expect(result.scanCapped).toBe(true);
      expect(keysOf(result[field])).toEqual(topOf("2", 2));
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/library 1.*library timeout/));
    });

    it("reports an error when every queried library fails", async () => {
      failLibraryReads(["1", "2"]);
      if (tool === "get_popular_content") {
        await expect(run()).rejects.toThrow(/Error getting popular content/);
      } else {
        const result = parse(await run());
        expect(result.error).toMatch(/not available/i);
        expect(result[field]).toEqual([]);
      }
      for (const key of ["1", "2"]) {
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`library ${key}: library timeout`));
      }
    });

    it("accepts a successful empty library alongside a failure", async () => {
      failLibraryReads(["1"], []);
      const result = parse(await run());
      expect(result).toMatchObject({ scanCapped: true, [field]: [] });
      expect(result.error).toBeUndefined();
    });

    it("accepts a server with no libraries", async () => {
      serve({});
      const result = parse(await run());
      expect(result[field]).toEqual([]);
      expect(result.scanCapped).toBeUndefined();
      expect(result.error).toBeUndefined();
    });
  });

  it("advertises the recency metric and the existing duration spelling", () => {
    const popular = PLEX_TOOL_SCHEMAS.find((schema) => schema.name === "get_popular_content");
    const metrics = popular?.inputSchema.properties as { metric: { enum: string[] } };
    expect(metrics.metric.enum).toEqual(expect.arrayContaining(["plays", "recent", "duration"]));
  });

  it("counts only the library requested by get_fully_watched", async () => {
    const calls = failLibraryReads(["1"]);
    const result = parse(await tools.getFullyWatched("1"));
    expect(result.error).toBe("Fully watched data not available");
    expect(calls.mock.calls.some(([path]) => path === "/library/sections/2/all")).toBe(false);
  });
});

describe("a library with fewer views than the limit costs one request", () => {
  /** 30 views, then a long tail of items never viewed: the shape of most real libraries. */
  const fewViews = () => ({
    "1": [
      ...viewed("1", 30, 3_000_000, 900),
      ...Array.from({ length: 6_000 }, (_, n) => ({ ratingKey: `1-u${n}`, title: `1-u${n}`, type: "movie", viewCount: 0 })),
    ],
  });
  const libraryRequests = (spy: ReturnType<typeof serve>) =>
    spy.mock.calls.filter((call: unknown[]) => /^\/library\/sections\/\d+\/all$/.test(call[0] as string)).length;

  it("getRecentlyWatched at its default limit", async () => {
    const spy = serve(fewViews());

    const result = parse(await tools.getRecentlyWatched());

    expect(result.note).toBe(RECENT_NOTE);
    expect(keysOf(result.recentlyWatched)).toEqual(topOf("1", 30));
    expect(result.scanCapped).toBeUndefined();
    expect(libraryRequests(spy)).toBe(1);
  });

  it("getWatchHistory at its default limit", async () => {
    const spy = serve(fewViews());

    const result = parse(await tools.getWatchHistory());

    expect(result.note).toBe(HISTORY_NOTE);
    expect(keysOf(result.watchHistory)).toEqual(topOf("1", 30));
    expect(result.scanCapped).toBeUndefined();
    expect(libraryRequests(spy)).toBe(1);
  });

  it("getPopularContent by recency at its default limit", async () => {
    const spy = serve(fewViews());

    const result = parse(await tools.getPopularContent(30, "recent"));

    expect(keysOf(result.popularContent)).toHaveLength(30);
    expect(result.scanCapped).toBeUndefined();
    expect(libraryRequests(spy)).toBe(1);
  });
});

describe("a few in-progress items among a full page of views still cost one request", () => {
  // One in-progress item, then twice the limit in views. A page of exactly `limit` rows
  // keeps limit - 1 views and has to fetch again; a page of 2 × limit has room for both.
  const busy = (limit: number) => ({
    "1": [...inProgress("1", 1, 4_000_000), ...viewed("1", 2 * limit + 10, 3_000_000, 900)],
  });
  const libraryRequests = (spy: ReturnType<typeof serve>) =>
    spy.mock.calls.filter((call: unknown[]) => /^\/library\/sections\/\d+\/all$/.test(call[0] as string)).length;

  it("getRecentlyWatched at its default limit", async () => {
    const limit = DEFAULT_LIMITS.recentlyWatched;
    const spy = serve(busy(limit));

    const result = parse(await tools.getRecentlyWatched());

    expect(keysOf(result.recentlyWatched)).toEqual(topOf("1", limit));
    expect(libraryRequests(spy)).toBe(1);
  });

  it("getWatchHistory at its default limit", async () => {
    const limit = DEFAULT_LIMITS.watchHistory;
    const spy = serve(busy(limit));

    const result = parse(await tools.getWatchHistory());

    expect(keysOf(result.watchHistory)).toEqual(topOf("1", limit));
    expect(libraryRequests(spy)).toBe(1);
  });
});

describe("getFullyWatched fallback ranks by plays, as its merge does", () => {
  it("keeps a much-played item that was last viewed long ago", async () => {
    // More than LIMIT items viewed more recently, each played less.
    const rows = { "1": [...viewed("1", 30, 2_000_000, 50), { ...viewed("c", 1, 10, 99)[0], ratingKey: "classic" }] };
    serve(rows);

    const result = parse(await tools.getFullyWatched(undefined, "all", LIMIT));

    expect(result.note).toBe(FULLY_NOTE);
    expect(result.fullyWatched[0].ratingKey).toBe("classic");
  });

  it("does not list unwatched items (negative control)", async () => {
    serve({ "1": [...viewed("1", 3, 100, 9), ...inProgress("1", 10, 50)] });

    const result = parse(await tools.getFullyWatched(undefined, "all", 10));

    expect(result.note).toBe(FULLY_NOTE);
    expect(keysOf(result.fullyWatched)).toEqual(["1-0", "1-1", "1-2"]);
  });
});

describe("getPopularContent above one Plex page", () => {
  it("returns more than PLEX_CONTAINER_SIZE items from a single library", async () => {
    const want = PLEX_CONTAINER_SIZE + 5;
    serve({ "1": viewed("1", want + 10, 5_000_000, 5_000) });

    const result = parse(await tools.getPopularContent(30, "plays", "all", want));

    expect(keysOf(result.popularContent)).toEqual(topOf("1", want));
  });
});
