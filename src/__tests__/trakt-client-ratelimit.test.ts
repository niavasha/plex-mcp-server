import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";

// Unlike the other Trakt client tests, this file keeps the real sleep() and drives it with
// fake timers, because what it checks is when a request is sent.
import { TraktClient } from "../trakt/client.js";
import { TokenHolder } from "../trakt/token-store.js";

const API = "https://api.trakt.tv";
/** Fake clock start: far from 0, so the client's first request needs no spacing wait. */
const T0 = 1_000_000;

let warnSpy: MockInstance<typeof console.warn>;
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  warnSpy.mockRestore();
});

describe("TraktClient request spacing around a 429", () => {
  it("a request already waiting its turn when a 429 lands waits for the raised spacing too", async () => {
    const client = new TraktClient({ baseUrl: API, clientId: "CLIENT", tokens: new TokenHolder(null, { accessToken: "A1" }) });
    const sentAt: Array<{ path: string; at: number }> = [];
    let statsCalls = 0;
    (client as unknown as { http: { defaults: { adapter: unknown } } }).http.defaults.adapter = async (
      config: InternalAxiosRequestConfig
    ) => {
      const path = config.url ?? "";
      sentAt.push({ path, at: Date.now() - T0 });
      const ok = { status: 200, statusText: "", headers: AxiosHeaders.from({}), config, request: {}, data: {} };
      if (path === "/users/me/stats" && ++statsCalls === 1) {
        // The 429 comes back 500 ms after the request went out.
        await new Promise((r) => setTimeout(r, 500));
        const response = { ...ok, status: 429, headers: AxiosHeaders.from({ "retry-after": "10" }) };
        throw new AxiosError("Request failed with status code 429", "ERR_BAD_REQUEST", config, {}, response);
      }
      return ok;
    };

    const limited = client.getUserStats(); // sent at 0 ms; its 429 lands at 500 ms
    await vi.advanceTimersByTimeAsync(100);
    const waiting = client.getCurrentUser(); // queued at 100 ms, due its turn at 1,000 ms
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all([limited, waiting]);

    const me = sentAt.find((s) => s.path === "/users/me");
    // The 429 at 500 ms asked for 10 s. Sent at 1,000 ms, this request would land well inside it.
    expect(me?.at).toBeGreaterThanOrEqual(9_000);
  });
});
