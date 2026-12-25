import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { PlexTools } from "../plex/tools.js";
import { PlexClient } from "../plex/client.js";
import { createPlexToolRegistry } from "../plex/tool-registry.js";
import { LibraryMovieRecord } from "../plex/types.js";

// Follow-up to the review of #249. The schema declares userId a string, but nothing checks
// a call's arguments against the schema, and get_user_stats shows account IDs as numbers,
// so a client can send userId: 1. Since #249 the ID is compared with plex.tv's list as a
// string, so the number 1 matched nothing, not even the owner. An empty or null userId,
// which used to mean "no user", was looked up as an account as well.
//
// These tests go through the registry's handlers with real PlexTools, as a tool call does.

const movie = (ratingKey: string, viewCount: number): LibraryMovieRecord => ({
  ratingKey,
  title: `Movie ${ratingKey}`,
  year: 2020,
  viewCount,
  lastViewedAt: viewCount > 0 ? 1000 : undefined,
  rating: 7,
  genres: ["Drama"],
  directors: [],
  actors: [],
});

/** Five watched movies (enough for a profile) and the given unwatched ones. */
const library = (prefix: string, unwatched: number) => [
  ...Array.from({ length: 5 }, (_, i) => movie(`${prefix}-w${i}`, 1)),
  ...Array.from({ length: unwatched }, (_, i) => movie(`${prefix}-u${i}`, 0)),
];

const parse = (response: { content: Array<{ type: string; text?: string }> }) => JSON.parse(response.content[0].text!);

const HISTORY_FALLBACK_NOTE = "Generated from library metadata (fallback method)";

describe("userId as a tool call sends it", () => {
  const ORIGINAL_TRAKT_TOKEN = process.env.TRAKT_ACCESS_TOKEN;
  let ownerClient: PlexClient;
  let userClient: PlexClient;
  let traktFunctions: {
    hasTraktSignIn: Mock<() => boolean>;
    traktGetUserStats: Mock<() => Promise<Record<string, unknown>>>;
    getWatchedMovieTitles: Mock<() => Promise<Array<{ title: string; year: number; plays: number }> | null>>;
  };
  let handle: (name: string, args: Record<string, unknown>) => ReturnType<ReturnType<typeof createPlexToolRegistry>["handle"]>;

  beforeEach(() => {
    process.env.TRAKT_ACCESS_TOKEN = "test-trakt-access";
    // The session history endpoint is down, so get_watch_history takes its library fallback,
    // the only path of that tool that looks the account up.
    const makeRequest = (libraries: number) =>
      vi.fn(async (path: string) => {
        if (path === "/identity") return { MediaContainer: { machineIdentifier: "machine-1" } };
        if (path === "/library/sections") return { MediaContainer: { Directory: [] }, libraries };
        throw new Error(`${path} is down`);
      });
    userClient = {
      makeRequest: makeRequest(1),
      getLibraryMoviesWithMeta: vi.fn(async () => library("user", 1)),
    } as unknown as PlexClient;
    ownerClient = {
      makeRequest: makeRequest(1),
      getLibraryMoviesWithMeta: vi.fn(async () => library("owner", 3)),
      getAccountServerToken: vi.fn(async (_machine: string, accountId: string) => (accountId === "42" ? "user-token" : undefined)),
      withToken: vi.fn(() => userClient),
    } as unknown as PlexClient;
    traktFunctions = {
      hasTraktSignIn: vi.fn(() => true),
      traktGetUserStats: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
      getWatchedMovieTitles: vi.fn(async () => null),
    };
    const registry = createPlexToolRegistry(new PlexTools(ownerClient), { traktFunctions });
    handle = (name, args) => registry.handle(name, args);
  });

  afterEach(() => {
    if (ORIGINAL_TRAKT_TOKEN === undefined) delete process.env.TRAKT_ACCESS_TOKEN;
    else process.env.TRAKT_ACCESS_TOKEN = ORIGINAL_TRAKT_TOKEN;
  });

  describe("get_recommendations", () => {
    it("takes the number 1 as the owner's account, as it takes the string", async () => {
      const result = parse(await handle("get_recommendations", { libraryKey: "1", userId: 1 }));

      expect(ownerClient.getAccountServerToken).toHaveBeenCalledWith("machine-1", "1");
      expect(result).toMatchObject({ success: true, userId: "1", unwatchedCount: 3 });
      // The configured Trakt account is the owner's, so it is used for the owner.
      expect(traktFunctions.traktGetUserStats).toHaveBeenCalledTimes(1);
    });

    it("takes a number as another user's account, as it takes the string", async () => {
      const result = parse(await handle("get_recommendations", { libraryKey: "1", userId: 42 }));

      expect(ownerClient.getAccountServerToken).toHaveBeenCalledWith("machine-1", "42");
      expect(ownerClient.withToken).toHaveBeenCalledWith("user-token");
      expect(result).toMatchObject({ success: true, userId: "42", unwatchedCount: 1 });
      expect(traktFunctions.traktGetUserStats).not.toHaveBeenCalled();
    });

    it.each([[""], ["  "], [null]])("takes userId %j as no user: the configured account, with no plex.tv lookup", async (userId) => {
      const result = parse(await handle("get_recommendations", { libraryKey: "1", userId }));

      expect(ownerClient.getAccountServerToken).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: true, userId: "server_owner", unwatchedCount: 3 });
      expect(traktFunctions.traktGetUserStats).toHaveBeenCalledTimes(1);
    });

    it.each([[{ id: 1 }], [true], [1.5]])("refuses userId %j, which names no account", async (userId) => {
      const call = handle("get_recommendations", { libraryKey: "1", userId });

      await expect(call).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
      await expect(call).rejects.toThrow(/userId must be a Plex account ID/);
      expect(ownerClient.getAccountServerToken).not.toHaveBeenCalled();
      expect(ownerClient.getLibraryMoviesWithMeta).not.toHaveBeenCalled();
    });

    // Controls: strings and an omitted userId behave as they did.
    it("still reads the owner's library for the string \"1\" (control)", async () => {
      const result = parse(await handle("get_recommendations", { libraryKey: "1", userId: "1" }));

      expect(ownerClient.getAccountServerToken).toHaveBeenCalledWith("machine-1", "1");
      expect(result).toMatchObject({ success: true, userId: "1", unwatchedCount: 3 });
    });

    it("still reads another user's library for the string \"42\" (control)", async () => {
      const result = parse(await handle("get_recommendations", { libraryKey: "1", userId: "42" }));

      expect(ownerClient.withToken).toHaveBeenCalledWith("user-token");
      expect(result).toMatchObject({ success: true, userId: "42", unwatchedCount: 1 });
    });

    it("still fails for an account plex.tv does not list (control)", async () => {
      await expect(handle("get_recommendations", { libraryKey: "1", userId: "77" })).rejects.toThrow(
        "No access token for account 77"
      );
    });

    it("still uses the configured account when userId is left out (control)", async () => {
      const result = parse(await handle("get_recommendations", { libraryKey: "1" }));

      expect(ownerClient.getAccountServerToken).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: true, userId: "server_owner", unwatchedCount: 3 });
    });
  });

  describe("get_watch_history, on its library fallback", () => {
    it("takes the number 1 as the owner's account, as it takes the string", async () => {
      const result = parse(await handle("get_watch_history", { userId: 1 }));

      expect(ownerClient.getAccountServerToken).toHaveBeenCalledWith("machine-1", "1");
      expect(result.error).toBeUndefined();
      expect(result.note).toBe(HISTORY_FALLBACK_NOTE);
    });

    it("takes a number as another user's account, and reads the libraries with that user's token", async () => {
      const result = parse(await handle("get_watch_history", { userId: 42 }));

      expect(ownerClient.withToken).toHaveBeenCalledWith("user-token");
      expect(userClient.makeRequest).toHaveBeenCalledWith("/library/sections");
      expect(result.error).toBeUndefined();
      expect(result.note).toBe(HISTORY_FALLBACK_NOTE);
    });

    it.each([[""], [null]])("takes userId %j as no user, with no plex.tv lookup", async (userId) => {
      const result = parse(await handle("get_watch_history", { userId }));

      expect(ownerClient.getAccountServerToken).not.toHaveBeenCalled();
      expect(result.error).toBeUndefined();
      expect(result.note).toBe(HISTORY_FALLBACK_NOTE);
    });

    it("refuses a userId that names no account", async () => {
      await expect(handle("get_watch_history", { userId: { id: 1 } })).rejects.toThrow(/userId must be a Plex account ID/);
    });

    it("still falls back as the owner for the string \"1\" (control)", async () => {
      const result = parse(await handle("get_watch_history", { userId: "1" }));

      expect(ownerClient.getAccountServerToken).toHaveBeenCalledWith("machine-1", "1");
      expect(result.note).toBe(HISTORY_FALLBACK_NOTE);
    });

    it("still says why an account plex.tv does not list got no rows (control)", async () => {
      const result = parse(await handle("get_watch_history", { userId: "77" }));

      expect(result.error).toBe("Watch history not available");
      expect(result.reason).toMatch(/No access token for account 77/);
    });
  });
});
