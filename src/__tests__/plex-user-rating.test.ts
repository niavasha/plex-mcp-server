import { describe, it, expect, vi, beforeEach } from "vitest";
import { PlexTools } from "../plex/tools.js";
import { PlexClient } from "../plex/client.js";
import { createPlexToolRegistry } from "../plex/tool-registry.js";
import { withAnnotations } from "../shared/tool-annotations.js";

/**
 * A user's own rating (userRating) must reach the client and stay apart from the
 * critic/audience scores (rating, audienceRating). An unrated item reports null,
 * never 0, so a watched item is never read as a liked one.
 */

function createMockClient() {
  return {
    makeRequest: vi.fn(),
    fetchAllPages: vi.fn(),
    rateMedia: vi.fn(),
    markAsWatched: vi.fn(),
    markAsUnwatched: vi.fn(),
    getPlexTypeId: vi.fn((type: string) => PlexClient.prototype.getPlexTypeId.call(null, type)),
  } as unknown as PlexClient & {
    makeRequest: ReturnType<typeof vi.fn>;
    fetchAllPages: ReturnType<typeof vi.fn>;
    rateMedia: ReturnType<typeof vi.fn>;
    markAsWatched: ReturnType<typeof vi.fn>;
    markAsUnwatched: ReturnType<typeof vi.fn>;
  };
}

function parse(response: { content: Array<{ text: string }> }) {
  return JSON.parse(response.content[0].text);
}

const SECTIONS = {
  MediaContainer: {
    Directory: [
      { key: "1", title: "Films", type: "movie" },
      { key: "2", title: "Séries TV", type: "show" },
      { key: "5", title: "Music", type: "artist" },
    ],
  },
};

describe("userRating", () => {
  let client: ReturnType<typeof createMockClient>;
  let tools: PlexTools;

  beforeEach(() => {
    client = createMockClient();
    tools = new PlexTools(client);
  });

  describe("get_media_details", () => {
    const details = async (item: Record<string, unknown>) => {
      client.makeRequest.mockResolvedValue({ MediaContainer: { Metadata: [item] } });
      return parse(await tools.getMediaDetails("10906")).details;
    };

    it("returns a rated movie's userRating next to, and distinct from, rating", async () => {
      const d = await details({
        ratingKey: "10906", title: "Tetris", type: "movie",
        rating: 8.1, audienceRating: 8.8, userRating: 10.0, lastRatedAt: 1732664074,
      });
      expect(d.userRating).toBe(10);
      expect(d.rating).toBe(8.1);
      expect(d.audienceRating).toBe(8.8);
      expect(d.lastRatedAt).toBe(1732664074);
    });

    it("reports an unrated movie as null, never 0, even when watched", async () => {
      const d = await details({ ratingKey: "2346", title: "#Chef", type: "movie", rating: 8.7, viewCount: 3 });
      expect(d.userRating).toBeNull();
      expect(d.rating).toBe(8.7);
    });

    it("returns a rated show's userRating", async () => {
      const d = await details({ ratingKey: "500", title: "A Show", type: "show", audienceRating: 7.2, userRating: 6 });
      expect(d.userRating).toBe(6);
      expect(d.rating).toBeUndefined();
    });

    it("reports an unrated show as null", async () => {
      const d = await details({ ratingKey: "63753", title: "2 Broke Girls", type: "show", audienceRating: 7.2 });
      expect(d.userRating).toBeNull();
    });

    it("reads a userRating sent as a string (XML-style servers)", async () => {
      const d = await details({ ratingKey: "1", title: "X", type: "movie", userRating: "7.0" });
      expect(d.userRating).toBe(7);
    });
  });

  describe("get_rated_items", () => {
    it("lists rated movies, shows and seasons from every movie and show library, best first", async () => {
      client.makeRequest.mockResolvedValue(SECTIONS);
      client.fetchAllPages.mockImplementation(async (endpoint: string, params: Record<string, unknown>) => {
        if (endpoint === "/library/sections/1/all" && params.type === 1) {
          return [
            { ratingKey: "7335", title: "Monkey Man", type: "movie", year: 2024, userRating: 8, rating: 8.9, lastRatedAt: 1729154472 },
            { ratingKey: "10906", title: "Tetris", type: "movie", year: 2023, userRating: 10, rating: 8.1, lastRatedAt: 1732664074 },
          ];
        }
        if (endpoint === "/library/sections/2/all" && params.type === 2) {
          return [{ ratingKey: "500", title: "A Show", type: "show", userRating: 9, audienceRating: 7.2 }];
        }
        if (endpoint === "/library/sections/2/all" && params.type === 3) {
          // Plex apps rate the season when a show has only one.
          return [{ ratingKey: "77700", title: "Season 1", type: "season", parentTitle: "VisionQuest", parentRatingKey: "77699", index: 1, userRating: 7 }];
        }
        return [];
      });

      const result = parse(await tools.getRatedItems());

      expect(result.items.map((i: { title: string }) => i.title)).toEqual(["Tetris", "A Show", "Monkey Man", "Season 1"]);
      expect(result.totalRated).toBe(4);
      expect(result.items[0]).toMatchObject({ userRating: 10, rating: 8.1, library: "Films", type: "movie" });
      expect(result.items[1]).toMatchObject({ userRating: 9, library: "Séries TV", type: "show" });
      expect(result.items[3]).toMatchObject({ type: "season", showTitle: "VisionQuest", showRatingKey: "77699", seasonNumber: 1, userRating: 7 });

      // Movie, show and season listings only, each asked to filter on userRating server-side.
      const calls = client.fetchAllPages.mock.calls;
      expect(calls).toHaveLength(3);
      for (const [, params] of calls) expect(params).toMatchObject({ "userRating>>": 0 });
      expect(calls.map(([endpoint]) => endpoint)).not.toContain("/library/sections/5/all");
    });

    it("drops unrated items even if the server ignores the filter", async () => {
      client.makeRequest.mockResolvedValue(SECTIONS);
      client.fetchAllPages.mockImplementation(async (endpoint: string) =>
        endpoint === "/library/sections/1/all"
          ? [
              { ratingKey: "2346", title: "#Chef", type: "movie", rating: 8.7, viewCount: 3 },
              { ratingKey: "10906", title: "Tetris", type: "movie", userRating: 10 },
            ]
          : []
      );

      const result = parse(await tools.getRatedItems());
      expect(result.items.map((i: { title: string }) => i.title)).toEqual(["Tetris"]);
    });

    it("returns an empty list when nothing is rated", async () => {
      client.makeRequest.mockResolvedValue(SECTIONS);
      client.fetchAllPages.mockResolvedValue([]);
      const result = parse(await tools.getRatedItems());
      expect(result).toMatchObject({ totalRated: 0, items: [] });
    });

    it("limits to one library and one type", async () => {
      client.makeRequest.mockResolvedValue(SECTIONS);
      client.fetchAllPages.mockResolvedValue([
        { ratingKey: "9", title: "Ep", type: "episode", grandparentTitle: "A Show", grandparentRatingKey: "500", parentIndex: 1, index: 2, userRating: 4 },
      ]);

      const result = parse(await tools.getRatedItems("2", "episode"));
      expect(client.fetchAllPages).toHaveBeenCalledTimes(1);
      expect(client.fetchAllPages).toHaveBeenCalledWith("/library/sections/2/all", { type: 4, "userRating>>": 0 });
      expect(result.items[0]).toMatchObject({ showTitle: "A Show", seasonNumber: 1, episodeNumber: 2, userRating: 4 });
    });

    it("applies the limit after sorting", async () => {
      client.makeRequest.mockResolvedValue(SECTIONS);
      client.fetchAllPages.mockImplementation(async (endpoint: string) =>
        endpoint === "/library/sections/1/all"
          ? [
              { ratingKey: "1", title: "Low", type: "movie", userRating: 2 },
              { ratingKey: "2", title: "High", type: "movie", userRating: 9 },
            ]
          : []
      );
      const result = parse(await tools.getRatedItems(undefined, undefined, 1));
      expect(result.items.map((i: { title: string }) => i.title)).toEqual(["High"]);
      expect(result.totalRated).toBe(2);
    });

    it("rejects an unknown library", async () => {
      client.makeRequest.mockResolvedValue(SECTIONS);
      await expect(tools.getRatedItems("99")).rejects.toThrow(/Library not found: 99/);
    });

    it("never writes", async () => {
      client.makeRequest.mockResolvedValue(SECTIONS);
      client.fetchAllPages.mockResolvedValue([{ ratingKey: "1", title: "X", type: "movie", userRating: 5 }]);
      await tools.getRatedItems();
      for (const [, , method] of client.makeRequest.mock.calls) expect(method ?? "GET").toBe("GET");
      expect(client.rateMedia).not.toHaveBeenCalled();
      expect(client.markAsWatched).not.toHaveBeenCalled();
      expect(client.markAsUnwatched).not.toHaveBeenCalled();
    });

    it("is registered and advertised as read-only", () => {
      expect(createPlexToolRegistry(tools).has("get_rated_items")).toBe(true);
      const [schema] = withAnnotations([{ name: "get_rated_items", description: "", inputSchema: { type: "object" as const, properties: {} } }]);
      expect(schema.annotations).toMatchObject({ readOnlyHint: true });
    });
  });
});
