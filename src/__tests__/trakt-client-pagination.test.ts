import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import util from "node:util";
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";

// The client spaces requests at least a second apart and waits out a 429; skip the real waits.
vi.mock("../shared/utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/utils.js")>()),
  sleep: vi.fn(async () => {}),
}));

import { TraktClient } from "../trakt/client.js";
import { TokenHolder } from "../trakt/token-store.js";
import { TraktPagingError, TraktRequestError } from "../trakt/errors.js";
import { sleep } from "../shared/utils.js";
import {
  TRAKT_PAGE_SIZE,
  TRAKT_MAX_PAGES,
  TRAKT_INITIAL_RATE_LIMIT_DELAY,
  TRAKT_MAX_RETRY_AFTER,
} from "../trakt/constants.js";

const API = "https://api.trakt.tv";
/** Trakt's page size when no `limit` is sent (live check, 2026-12-25). */
const TRAKT_DEFAULT_LIMIT = 100;
const TOKEN = "SENTINELACCESS0123";
const BODY_SENTINEL = "SENTINELBODY0123";

type Req = { path: string; page?: number; limit?: number; auth?: string };
type Ok = { status: number; data?: unknown; headers?: Record<string, string> };
type Reply = Ok | { networkError: string };

/**
 * Route every API request of `client` through `handler`, recording each one.
 * Replacing the adapter keeps the client's own interceptors (spacing, Bearer,
 * 429 retry, error scrubbing) in the path.
 */
function route(client: TraktClient, handler: (req: Req) => Reply | Promise<Reply>): Req[] {
  const calls: Req[] = [];
  const adapter = async (config: InternalAxiosRequestConfig) => {
    const url = new URL(config.url ?? "", API);
    const params: Record<string, unknown> = { ...Object.fromEntries(url.searchParams), ...(config.params ?? {}) };
    const req: Req = {
      path: url.pathname,
      page: params.page === undefined ? undefined : Number(params.page),
      limit: params.limit === undefined ? undefined : Number(params.limit),
      auth: (AxiosHeaders.from(config.headers).get("Authorization") as string | undefined) ?? undefined,
    };
    calls.push(req);
    const reply = await handler(req);
    if ("networkError" in reply) {
      throw new AxiosError("socket hang up", reply.networkError, config, {});
    }
    const response = {
      status: reply.status,
      statusText: "",
      headers: AxiosHeaders.from(reply.headers ?? {}),
      config,
      request: {},
      data: reply.data ?? "",
    };
    if (reply.status < 200 || reply.status >= 300) {
      throw new AxiosError(`Request failed with status code ${reply.status}`, "ERR_BAD_RESPONSE", config, {}, response);
    }
    return response;
  };
  (client as unknown as { http: { defaults: { adapter: unknown } } }).http.defaults.adapter = adapter;
  return calls;
}

const watchedMovie = (id: number) => ({
  plays: 1,
  last_watched_at: "2026-01-01T00:00:00.000Z",
  last_updated_at: "2026-01-01T00:00:00.000Z",
  movie: { title: `Movie ${id}`, year: 2000, ids: { trakt: id } },
});

// Live shape: watched-show items carry no `seasons` (checked 2026-12-25).
const watchedShow = (id: number) => ({
  plays: 3,
  last_watched_at: "2026-01-01T00:00:00.000Z",
  last_updated_at: "2026-01-01T00:00:00.000Z",
  show: { title: `Show ${id}`, year: 2000, ids: { trakt: id } },
});

/**
 * Serve `total` items the way Trakt does: `limit` per page (100 if none is sent,
 * clamped to `maxLimit`), Trakt IDs 1..total, and the four X-Pagination headers
 * computed on the limit actually applied, unless `headers: false`.
 */
function traktList(
  make: (id: number) => unknown,
  total: number,
  opts: { headers?: boolean; maxLimit?: number } = {}
): (req: Req) => Ok {
  return (req) => {
    const limit = Math.min(req.limit ?? TRAKT_DEFAULT_LIMIT, opts.maxLimit ?? TRAKT_PAGE_SIZE);
    const page = req.page ?? 1;
    const start = (page - 1) * limit;
    const count = Math.max(0, Math.min(limit, total - start));
    const data = Array.from({ length: count }, (_, i) => make(start + i + 1));
    const headers: Record<string, string> =
      opts.headers === false
        ? {}
        : {
            "x-pagination-page": String(page),
            "x-pagination-limit": String(limit),
            "x-pagination-page-count": String(Math.max(1, Math.ceil(total / limit))),
            "x-pagination-item-count": String(total),
          };
    return { status: 200, data, headers };
  };
}

/** `list`, with some of its headers replaced (a value of undefined removes the header). */
function withHeaders(list: (req: Req) => Ok, override: (req: Req) => Record<string, string | undefined>) {
  return (req: Req): Ok => {
    const reply = list(req);
    const headers: Record<string, string> = { ...reply.headers };
    for (const [name, value] of Object.entries(override(req))) {
      if (value === undefined) delete headers[name];
      else headers[name] = value;
    }
    return { ...reply, headers };
  };
}

const ids = (items: Array<{ movie?: { ids: { trakt: number } }; show?: { ids: { trakt: number } } }>) =>
  items.map((item) => (item.movie ?? item.show)!.ids.trakt);
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

function newClient() {
  return new TraktClient({ baseUrl: API, clientId: "CLIENT", tokens: new TokenHolder(null, { accessToken: TOKEN }) });
}

let warnSpy: MockInstance<typeof console.warn>;
beforeEach(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warnSpy.mockRestore();
});

describe("TraktClient watched lists read every page", () => {
  it("returns every watched film, asking for TRAKT_PAGE_SIZE a page", async () => {
    const total = 2 * TRAKT_PAGE_SIZE + 17;
    const client = newClient();
    const calls = route(client, traktList(watchedMovie, total));

    const movies = await client.getWatchedMovies();

    expect(movies).toHaveLength(total);
    expect(ids(movies)).toEqual(range(total));
    expect(calls.map((c) => c.page)).toEqual([1, 2, 3]);
    expect(calls.every((c) => c.path === "/sync/watched/movies" && c.limit === TRAKT_PAGE_SIZE)).toBe(true);
  });

  it("returns every watched show", async () => {
    const total = TRAKT_PAGE_SIZE + 1;
    const client = newClient();
    const calls = route(client, traktList(watchedShow, total));

    const shows = await client.getWatchedShows();

    expect(ids(shows)).toEqual(range(total));
    expect(calls.map((c) => c.page)).toEqual([1, 2]);
    expect(calls.every((c) => c.path === "/sync/watched/shows")).toBe(true);
  });

  it("reads every item when Trakt clamps the limit below the one asked for", async () => {
    // Trakt's pagination guide: clients "should not assume that the requested limit is the limit that was actually applied".
    const total = 2 * TRAKT_PAGE_SIZE + 17;
    const client = newClient();
    const calls = route(client, traktList(watchedMovie, total, { maxLimit: TRAKT_DEFAULT_LIMIT }));
    const movies = await client.getWatchedMovies();
    expect(ids(movies)).toEqual(range(total));
    expect(calls).toHaveLength(Math.ceil(total / TRAKT_DEFAULT_LIMIT));
  });

  it("makes one request when everything fits on one page", async () => {
    const client = newClient();
    const calls = route(client, traktList(watchedMovie, 40));
    await expect(client.getWatchedMovies()).resolves.toHaveLength(40);
    expect(calls).toHaveLength(1);
  });

  it("sends the Bearer token on every page", async () => {
    const client = newClient();
    const calls = route(client, traktList(watchedMovie, 2 * TRAKT_PAGE_SIZE + 1));
    await client.getWatchedMovies();
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("treats a first reply without pagination headers as the whole list, even a full one", async () => {
    // Trakt's pagination guide: paginated responses carry the four X-Pagination headers.
    const client = newClient();
    const calls = route(client, traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE, { headers: false }));
    await expect(client.getWatchedMovies()).resolves.toHaveLength(TRAKT_PAGE_SIZE);
    expect(calls).toHaveLength(1);
  });

  it("stops at an empty page when the header promised more and the item count agrees", async () => {
    const client = newClient();
    const calls = route(
      client,
      withHeaders(traktList(watchedMovie, TRAKT_PAGE_SIZE), () => ({ "x-pagination-page-count": "5" }))
    );
    await expect(client.getWatchedMovies()).resolves.toHaveLength(TRAKT_PAGE_SIZE);
    expect(calls).toHaveLength(2);
  });
});

describe("TraktClient paging failures", () => {
  it("rejects an early empty page when the item count says more were due", async () => {
    const client = newClient();
    route(
      client,
      withHeaders(traktList(watchedMovie, TRAKT_PAGE_SIZE), () => ({
        "x-pagination-page-count": "5",
        "x-pagination-item-count": String(4 * TRAKT_PAGE_SIZE),
      }))
    );
    const err = await client.getWatchedMovies().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TraktPagingError);
    expect((err as Error).message).toContain(`${TRAKT_PAGE_SIZE}`);
    expect((err as Error).message).toContain(`${4 * TRAKT_PAGE_SIZE}`);
  });

  it("rejects a finished walk whose distinct items do not match the item count", async () => {
    const client = newClient();
    route(client, withHeaders(traktList(watchedMovie, 40), () => ({ "x-pagination-item-count": "41" })));
    await expect(client.getWatchedMovies()).rejects.toBeInstanceOf(TraktPagingError);
  });

  it("counts a film that moved to an earlier page mid-walk once, so the one it pushed out is not lost", async () => {
    // Film 3 is rewatched after page 1 and moves to the front: page 2 then repeats film 2
    // and never shows film 3. Both pages report 4 items, so only the distinct count can tell.
    const client = newClient();
    route(client, (req) => ({
      status: 200,
      data: (req.page === 1 ? [1, 2] : [2, 4]).map(watchedMovie),
      headers: { "x-pagination-page-count": "2", "x-pagination-item-count": "4" },
    }));
    const err = await client.getWatchedMovies().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TraktPagingError);
    expect((err as Error).message).toContain("3 distinct items but reported 4");
  });

  it("control: the same two pages with no repeat are read in full", async () => {
    const client = newClient();
    route(client, (req) => ({
      status: 200,
      data: (req.page === 1 ? [1, 2] : [3, 4]).map(watchedMovie),
      headers: { "x-pagination-page-count": "2", "x-pagination-item-count": "4" },
    }));
    expect(ids(await client.getWatchedMovies())).toEqual([1, 2, 3, 4]);
  });

  it("rejects a page count that is present but not a number, even with no item count to catch the short read", async () => {
    // Taking "abc" for "no header" would return page 1 (250 of 750) as the whole list.
    const client = newClient();
    const calls = route(
      client,
      withHeaders(traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE), () => ({
        "x-pagination-page-count": "abc",
        "x-pagination-item-count": undefined,
      }))
    );
    await expect(client.getWatchedMovies()).rejects.toBeInstanceOf(TraktPagingError);
    expect(calls).toHaveLength(1);
  });

  it("rejects an empty page-count header too, rather than take it for no header", async () => {
    const client = newClient();
    const calls = route(
      client,
      withHeaders(traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE), () => ({
        "x-pagination-page-count": "",
        "x-pagination-item-count": undefined,
      }))
    );
    await expect(client.getWatchedMovies()).rejects.toBeInstanceOf(TraktPagingError);
    expect(calls).toHaveLength(1);
  });

  it("rejects a walk during which an item was removed, rather than skip the one that moved up a page", async () => {
    // Film 5 is removed on Trakt right after page 1 is served: film 251 moves up onto page 1,
    // so page 2 starts at film 252, and the counts still agree at the end (599 and 599).
    const client = newClient();
    let watched = range(2 * TRAKT_PAGE_SIZE + 100);
    route(client, (req) => {
      const page = req.page ?? 1;
      const limit = req.limit ?? TRAKT_DEFAULT_LIMIT;
      const reply: Ok = {
        status: 200,
        data: watched.slice((page - 1) * limit, page * limit).map(watchedMovie),
        headers: {
          "x-pagination-page-count": String(Math.ceil(watched.length / limit)),
          "x-pagination-item-count": String(watched.length),
        },
      };
      if (page === 1) watched = watched.filter((id) => id !== 5);
      return reply;
    });
    await expect(client.getWatchedMovies()).rejects.toBeInstanceOf(TraktPagingError);
  });

  it("rejects a page after the first that has lost its pagination headers", async () => {
    const client = newClient();
    route(
      client,
      withHeaders(traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE), (req) =>
        req.page === 2 ? { "x-pagination-page-count": undefined, "x-pagination-item-count": undefined } : {}
      )
    );
    const err = await client.getWatchedMovies().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TraktPagingError);
    expect((err as Error).message).toMatch(/page 2/);
  });

  it("fails on the first reply when its page count is over TRAKT_MAX_PAGES, not 200 requests later", async () => {
    const client = newClient();
    const calls = route(
      client,
      withHeaders(traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE), () => ({
        "x-pagination-page-count": String(TRAKT_MAX_PAGES + 1),
      }))
    );
    const err = await client.getWatchedMovies().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TraktPagingError);
    expect((err as Error).message).toContain(String(TRAKT_MAX_PAGES + 1));
    expect(calls).toHaveLength(1);
  });

  it("fails as soon as a later reply raises the page count over TRAKT_MAX_PAGES", async () => {
    const client = newClient();
    const calls = route(
      client,
      withHeaders(traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE), (req) =>
        req.page === 2 ? { "x-pagination-page-count": String(TRAKT_MAX_PAGES + 1) } : {}
      )
    );
    await expect(client.getWatchedMovies()).rejects.toBeInstanceOf(TraktPagingError);
    expect(calls).toHaveLength(2);
  });

  it("reads a list of exactly TRAKT_MAX_PAGES pages to the end", async () => {
    const total = TRAKT_MAX_PAGES * TRAKT_PAGE_SIZE;
    const client = newClient();
    const calls = route(client, traktList(watchedMovie, total));
    await expect(client.getWatchedMovies()).resolves.toHaveLength(total);
    expect(calls).toHaveLength(TRAKT_MAX_PAGES);
  });

  it("returns an empty list for an account with nothing watched, after one request", async () => {
    const client = newClient();
    const calls = route(client, () => ({
      status: 200,
      data: [],
      headers: {
        "x-pagination-page": "1",
        "x-pagination-limit": String(TRAKT_PAGE_SIZE),
        "x-pagination-page-count": "0",
        "x-pagination-item-count": "0",
      },
    }));
    await expect(client.getWatchedMovies()).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("counts items with no Trakt ID one by one and never takes their page for a repeat", async () => {
    const client = newClient();
    const noId = () => ({ plays: 1, last_watched_at: "2026-01-01", last_updated_at: "2026-01-01", movie: { title: "Untitled", year: 2000, ids: {} } });
    // Both pages are identical, but with no IDs they cannot be told apart from two real pages.
    const calls = route(client, () => ({
      status: 200,
      data: [noId(), noId()],
      headers: { "x-pagination-page-count": "2", "x-pagination-item-count": "4" },
    }));
    await expect(client.getWatchedMovies()).resolves.toHaveLength(4);
    expect(calls).toHaveLength(2);
  });

  it("turns a failure after page 1 into TraktPagingError naming the page and the items read", async () => {
    const client = newClient();
    const list = traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE);
    route(client, (req) => (req.page === 2 ? { status: 500, data: { error: "server_error" } } : list(req)));
    const err = await client.getWatchedMovies().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TraktPagingError);
    expect((err as Error).message).toMatch(/page 2/);
    expect((err as Error).message).toContain(`after ${TRAKT_PAGE_SIZE} items`);
  });

  it("throws a failure on page 1 as it came, so a Trakt outage is not called a paging fault", async () => {
    const client = newClient();
    route(client, () => ({ status: 500, data: { error: "server_error" } }));
    const err = await client.getWatchedMovies().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TraktRequestError);
    expect(err).not.toBeInstanceOf(TraktPagingError);
    expect((err as TraktRequestError).status).toBe(500);
  });

  it("treats a page identical to the one before as TraktPagingError (Trakt ignored `page`)", async () => {
    const client = newClient();
    const list = traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE);
    const calls = route(client, (req) => list({ ...req, page: 1 }));
    const err = await client.getWatchedMovies().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TraktPagingError);
    expect((err as Error).message).toMatch(/same page/);
    expect(calls).toHaveLength(2);
  });

  it("treats a reply that is not a list as TraktPagingError", async () => {
    const client = newClient();
    route(client, () => ({ status: 200, data: { movies: [] } }));
    await expect(client.getWatchedMovies()).rejects.toBeInstanceOf(TraktPagingError);
  });
});

describe("paging errors carry no token or raw reply body", () => {
  it("passes on Trakt's own error text from a later page only cleaned and capped", async () => {
    const client = newClient();
    const l = full();
    const text = `\u001b[31m${BODY_SENTINEL}\u202e\n${"B".repeat(1000)}`;
    route(client, (r) => (r.page === 2 ? { status: 500, data: { error: "server_error", error_description: text } } : l(r)));
    const err = (await client.getWatchedMovies().catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(TraktPagingError);
    expect(err.message).toContain(BODY_SENTINEL);
    expect(err.message).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
    expect(err.message.length).toBeLessThanOrEqual(400);
  });

  const full = () => traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE);
  const cases: Array<[string, () => (req: Req) => Reply]> = [
    ["a network failure on page 2", () => { const l = full(); return (r) => (r.page === 2 ? { networkError: "ECONNRESET" } : l(r)); }],
    ["an HTTP 500 on page 2", () => { const l = full(); return (r) => (r.page === 2 ? { status: 500, data: { error: "server_error" } } : l(r)); }],
    ["an HTML page served with 200", () => () => ({ status: 200, data: `<html>${BODY_SENTINEL}</html>`, headers: { "x-pagination-page-count": "3" } })],
    ["a 200 object carrying error text", () => () => ({ status: 200, data: { error: "x", error_description: `\u001b[31m${BODY_SENTINEL}\n` } })],
    ["a repeated page", () => { const l = full(); return (r) => l({ ...r, page: 1 }); }],
    ["a page that lost its headers", () => withHeaders(full(), (r) => (r.page === 2 ? { "x-pagination-page-count": undefined } : {}))],
    ["an item count that does not match", () => withHeaders(traktList(watchedMovie, 40), () => ({ "x-pagination-item-count": "41" }))],
    ["a page count over the cap", () => withHeaders(full(), () => ({ "x-pagination-page-count": String(TRAKT_MAX_PAGES + 1) }))],
    ["an unreadable page-count header", () => withHeaders(full(), () => ({ "x-pagination-page-count": BODY_SENTINEL }))],
  ];

  it.each(cases)("%s", async (_name, makeHandler) => {
    const client = newClient();
    route(client, makeHandler());
    const err = await client.getWatchedMovies().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TraktPagingError);
    const text = util.inspect(err, { depth: 10 });
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(BODY_SENTINEL);
    expect(Object.getOwnPropertyNames(err).sort()).toEqual(["message", "name", "stack"]);
  });

  it("control: a successful axios response does hold the token, so the checks above can fail", async () => {
    const client = newClient();
    route(client, traktList(watchedMovie, 40));
    const http = (client as unknown as { http: { get: (url: string) => Promise<unknown> } }).http;
    const response = await http.get("/sync/watched/movies");
    expect(util.inspect(response, { depth: 10 })).toContain(TOKEN);
  });
});

describe("TraktClient rate limits during a paged walk", () => {
  it("caps the request spacing too, however many 429s come in a row", async () => {
    // Each 429 doubles the spacing. Twelve in a row from 1 s would reach 4,096 s, past the cap.
    const client = newClient();
    const delay = () => (client as unknown as { rateLimitDelay: number }).rateLimitDelay;
    const list = traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE);
    let limits = 0;
    let highest = 0;
    route(client, (req) => {
      highest = Math.max(highest, delay());
      if (req.page === 2 && limits < 12) {
        limits++;
        return { status: 429, headers: { "retry-after": "1" } };
      }
      return list(req);
    });
    await expect(client.getWatchedMovies()).resolves.toHaveLength(3 * TRAKT_PAGE_SIZE);
    // Control: the doubling really reached the cap, so a missing cap would show.
    expect(limits).toBe(12);
    expect(highest).toBe(TRAKT_MAX_RETRY_AFTER * 1000);
  });

  it("caps a huge Retry-After, so the wait stays a real wait instead of overflowing Node's timer", async () => {
    // Node fires any timer above 2^31-1 ms after 1 ms, which would turn the wait and the spacing off.
    const NODE_TIMER_MAX = 2 ** 31 - 1;
    const client = newClient();
    const delay = () => (client as unknown as { rateLimitDelay: number }).rateLimitDelay;
    const list = traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE);
    let limited = false;
    let delayOnRetry = 0;
    route(client, (req) => {
      if (req.page === 2 && !limited) {
        limited = true;
        return { status: 429, headers: { "retry-after": "99999999" } };
      }
      if (req.page === 2) delayOnRetry = delay();
      return list(req);
    });
    vi.mocked(sleep).mockClear();
    await expect(client.getWatchedMovies()).resolves.toHaveLength(3 * TRAKT_PAGE_SIZE);
    const waits = vi.mocked(sleep).mock.calls.map(([ms]) => ms);
    expect(Math.max(...waits)).toBeLessThanOrEqual(NODE_TIMER_MAX);
    expect(delayOnRetry).toBeLessThanOrEqual(NODE_TIMER_MAX);
    // Still a long wait: capped at TRAKT_MAX_RETRY_AFTER, not dropped.
    expect(Math.max(...waits)).toBe(TRAKT_MAX_RETRY_AFTER * 1000);
  });

  it("a reply to a request sent before a 429 does not end that 429's back-off", async () => {
    // trakt_sync_from_trakt walks films and shows at once: a shows reply already in flight
    // must not reset the spacing while the films walk is still waiting out its 429.
    const client = newClient();
    const delay = () => (client as unknown as { rateLimitDelay: number }).rateLimitDelay;
    let releaseEarly!: () => void;
    const early = new Promise<void>((r) => (releaseEarly = r));
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((r) => (releaseRetry = r));
    let retryArrived!: () => void;
    const retryReached = new Promise<void>((r) => (retryArrived = r));
    let statsCalls = 0;
    route(client, async (req) => {
      if (req.path === "/users/me") {
        await early;
        return { status: 200, data: { username: "someone" } };
      }
      statsCalls++;
      if (statsCalls === 1) return { status: 429, headers: { "retry-after": "10" } };
      retryArrived();
      await retryGate;
      return { status: 200, data: {} };
    });

    const inFlight = client.getCurrentUser(); // sent before the 429
    const limited = client.getUserStats(); // meets the 429, then waits to be retried
    await retryReached;
    const raised = delay();
    releaseEarly();
    await inFlight;

    // Control: the 429 really raised the spacing.
    expect(raised).toBeGreaterThan(TRAKT_INITIAL_RATE_LIMIT_DELAY);
    expect(delay()).toBe(raised);
    releaseRetry();
    await limited;
    expect(delay()).toBe(TRAKT_INITIAL_RATE_LIMIT_DELAY);
  });

  it("keeps the request spacing on when Retry-After is a date rather than seconds", async () => {
    const client = newClient();
    const delay = () => (client as unknown as { rateLimitDelay: number }).rateLimitDelay;
    const list = traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE);
    let limited = false;
    let delayOnRetry = 0;
    route(client, (req) => {
      if (req.page === 2 && !limited) {
        limited = true;
        return { status: 429, headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" } };
      }
      if (req.page === 2) delayOnRetry = delay();
      return list(req);
    });
    await expect(client.getWatchedMovies()).resolves.toHaveLength(3 * TRAKT_PAGE_SIZE);
    expect(Number.isFinite(delayOnRetry)).toBe(true);
    expect(delayOnRetry).toBeGreaterThan(TRAKT_INITIAL_RATE_LIMIT_DELAY);
  });

  it("re-requests the same page after a 429, then carries on", async () => {
    const client = newClient();
    const list = traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE);
    let limited = false;
    const calls = route(client, (req) => {
      if (req.page === 2 && !limited) {
        limited = true;
        return { status: 429, headers: { "retry-after": "1" } };
      }
      return list(req);
    });
    await expect(client.getWatchedMovies()).resolves.toHaveLength(3 * TRAKT_PAGE_SIZE);
    expect(calls.map((c) => c.page)).toEqual([1, 2, 2, 3]);
  });

  it("returns the request spacing to normal after the next success", async () => {
    const client = newClient();
    const delay = () => (client as unknown as { rateLimitDelay: number }).rateLimitDelay;
    const list = traktList(watchedMovie, 3 * TRAKT_PAGE_SIZE);
    let limited = false;
    let delayOnRetry = 0;
    let delayOnPage3 = 0;
    route(client, (req) => {
      if (req.page === 2 && !limited) {
        limited = true;
        return { status: 429, headers: { "retry-after": "1" } };
      }
      if (req.page === 2) delayOnRetry = delay();
      if (req.page === 3) delayOnPage3 = delay();
      return list(req);
    });
    await client.getWatchedMovies();
    // Control: the 429 really did raise the spacing, so the reset below is observable.
    expect(delayOnRetry).toBeGreaterThan(TRAKT_INITIAL_RATE_LIMIT_DELAY);
    // Back to normal by the very next request, not only once the walk is over.
    expect(delayOnPage3).toBe(TRAKT_INITIAL_RATE_LIMIT_DELAY);
    expect(delay()).toBe(TRAKT_INITIAL_RATE_LIMIT_DELAY);
  });
});
