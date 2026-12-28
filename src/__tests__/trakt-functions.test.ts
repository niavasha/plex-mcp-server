import { describe, it, expect, vi, beforeEach } from "vitest";
import { TraktMCPFunctions } from "../trakt/mcp-functions.js";
import { TRAKT_PREVIEW_LIMIT } from "../trakt/constants.js";
import { TraktPagingError } from "../trakt/errors.js";
import { SUMMARY_PREVIEW_LENGTH } from "../plex/constants.js";

const LONG_OVERVIEW = "C".repeat(1000);

function createMockPlexClient() {
  return {
    getWatchedMovies: vi.fn().mockResolvedValue([]),
    getWatchedEpisodes: vi.fn().mockResolvedValue([]),
    getCurrentSessions: vi.fn().mockResolvedValue([]),
    markAsWatched: vi.fn().mockResolvedValue(undefined),
    updateProgress: vi.fn().mockResolvedValue(undefined),
  };
}

function makeSearchResults(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    type: i % 2 === 0 ? "movie" : "show",
    score: 100 - i,
    movie: i % 2 === 0 ? { title: `Movie ${i}`, year: 2024, ids: { trakt: i }, overview: LONG_OVERVIEW } : undefined,
    show: i % 2 !== 0 ? { title: `Show ${i}`, year: 2024, ids: { trakt: i }, overview: LONG_OVERVIEW } : undefined,
  }));
}

describe("TraktMCPFunctions", () => {
  let trakt: TraktMCPFunctions;

  beforeEach(() => {
    process.env.TRAKT_CLIENT_ID = "test-client-id";
    process.env.TRAKT_CLIENT_SECRET = "test-client-secret";
    const plexClient = createMockPlexClient();
    trakt = new TraktMCPFunctions(plexClient as never);
  });

  describe("traktSearch", () => {
    it("respects custom limit", async () => {
      const results = makeSearchResults(50);
      // Mock the traktClient.search method by initializing then overriding
      // @ts-expect-error — force init for test
      trakt.isInitialized = true;
      // @ts-expect-error — mock traktClient
      trakt.traktClient = { search: vi.fn().mockResolvedValue(results) };

      const result = await trakt.traktSearch("test", undefined, undefined, 10);
      expect((result.results as unknown[]).length).toBe(10);
      expect(result.showing).toBe(10);
      expect(result.totalResults).toBe(50);
    });

    it("defaults to TRAKT_PREVIEW_LIMIT when no limit given", async () => {
      const results = makeSearchResults(200);
      // @ts-expect-error — force init for test
      trakt.isInitialized = true;
      // @ts-expect-error — mock traktClient
      trakt.traktClient = { search: vi.fn().mockResolvedValue(results) };

      const result = await trakt.traktSearch("test");
      expect((result.results as unknown[]).length).toBe(TRAKT_PREVIEW_LIMIT);
    });

    it("truncates overviews", async () => {
      const results = makeSearchResults(1);
      // @ts-expect-error — force init for test
      trakt.isInitialized = true;
      // @ts-expect-error — mock traktClient
      trakt.traktClient = { search: vi.fn().mockResolvedValue(results) };

      const result = await trakt.traktSearch("test");
      const item = (result.results as Array<{ movie?: { overview?: string }; show?: { overview?: string } }>)[0];
      const overview = item.movie?.overview || item.show?.overview || "";
      expect(overview.length).toBeLessThanOrEqual(SUMMARY_PREVIEW_LENGTH + 3);
    });
  });

  describe("traktSyncFromTrakt", () => {
    it("respects TRAKT_PREVIEW_LIMIT for watched items", async () => {
      const movies = Array.from({ length: 200 }, (_, i) => ({
        movie: { title: `Movie ${i}`, year: 2024 },
        plays: 1,
        last_watched_at: "2026-01-01",
      }));
      const shows = Array.from({ length: 200 }, (_, i) => ({
        show: { title: `Show ${i}`, year: 2024 },
        last_watched_at: "2026-01-01",
        seasons: [{ episodes: [{ number: 1 }] }],
      }));

      // @ts-expect-error — force init for test
      trakt.isInitialized = true;
      // @ts-expect-error — mock traktClient
      trakt.traktClient = {
        getWatchedMovies: vi.fn().mockResolvedValue(movies),
        getWatchedShows: vi.fn().mockResolvedValue(shows),
      };

      const result = await trakt.traktSyncFromTrakt();
      expect(result.success).toBe(true);
      const data = result.trakt_data as {
        movies: { items: unknown[]; totalShowing: number };
        shows: { items: unknown[]; totalShowing: number };
      };
      expect(data.movies.items.length).toBe(TRAKT_PREVIEW_LIMIT);
      expect(data.movies.totalShowing).toBe(TRAKT_PREVIEW_LIMIT);
      expect(data.shows.items.length).toBe(TRAKT_PREVIEW_LIMIT);
    });

    type SyncData = {
      movies: { count: number; items: Array<{ title: string }> };
      shows: { count: number; items: Array<{ title: string; totalEpisodes: number | null }> };
    };
    const movie = { movie: { title: "Heat", year: 1995 }, plays: 1, last_watched_at: "2026-01-01" };
    const show = (extra: Record<string, unknown>) => ({
      show: { title: "Severance", year: 2022 },
      plays: 9,
      last_watched_at: "2026-01-01",
      ...extra,
    });
    async function syncWith(shows: unknown[]) {
      // @ts-expect-error — force init for test
      trakt.isInitialized = true;
      // @ts-expect-error — mock traktClient
      trakt.traktClient = {
        getWatchedMovies: vi.fn().mockResolvedValue([movie]),
        getWatchedShows: vi.fn().mockResolvedValue(shows),
      };
      return trakt.traktSyncFromTrakt();
    }

    it("still succeeds when Trakt sends shows without seasons (the live shape), counting no episodes", async () => {
      const result = await syncWith([show({})]);
      expect(result.success).toBe(true);
      const data = result.trakt_data as SyncData;
      expect(data.movies.items.map((m) => m.title)).toEqual(["Heat"]);
      expect(data.shows.count).toBe(1);
      expect(data.shows.items[0].totalEpisodes).toBeNull();
    });

    it("adds up the episodes across seasons when Trakt sends them", async () => {
      const result = await syncWith([
        show({ seasons: [{ number: 1, episodes: [{}, {}] }, { number: 2, episodes: [{}, {}, {}] }] }),
      ]);
      expect((result.trakt_data as SyncData).shows.items[0].totalEpisodes).toBe(5);
    });

    it("counts an empty seasons list as no episodes, not as unknown", async () => {
      const result = await syncWith([show({ seasons: [] })]);
      expect((result.trakt_data as SyncData).shows.items[0].totalEpisodes).toBe(0);
    });
  });

  describe("getWatchedMovieTitles", () => {
    it("returns null and says why on stderr when the paged read fails", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        // @ts-expect-error — force init for test
        trakt.isInitialized = true;
        // @ts-expect-error — mock traktClient
        trakt.traktClient = {
          getWatchedMovies: vi.fn().mockRejectedValue(new TraktPagingError("Trakt listing /sync/watched/movies failed on page 7")),
        };
        await expect(trakt.getWatchedMovieTitles()).resolves.toBeNull();
        const lines = errSpy.mock.calls.map((c) => c.join(" "));
        expect(lines.some((l) => l.includes("failed on page 7"))).toBe(true);
      } finally {
        errSpy.mockRestore();
      }
    });
  });
});
