import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  DeviceSignIn,
  getActiveSignIn,
  replaceActiveSignIn,
  __resetDeviceSignInForTests,
  type DeviceAuthApi,
} from "../trakt/device-auth.js";
import type { TraktDeviceCode } from "../trakt/types.js";

const CODE: TraktDeviceCode = {
  device_code: "DEVICE123",
  user_code: "ABCD1234",
  verification_url: "https://auth.trakt.tv/activate",
  expires_in: 600,
  interval: 5,
};

type Reply = { status: number; body: string } | Error;

const tokens = (a = "ACCESS1", r = "REFRESH1") => ({ status: 200, body: JSON.stringify({ access_token: a, refresh_token: r }) });
const pending = (): Reply => ({ status: 400, body: "" });

/** A fake Trakt that answers each poll from a script; the last reply repeats. */
function fakeApi(replies: Reply[], code: TraktDeviceCode = CODE) {
  const polls: Array<{ code: string; signal: AbortSignal }> = [];
  const api: DeviceAuthApi = {
    requestDeviceCode: vi.fn(async () => code),
    pollDeviceToken: vi.fn(async (c: string, signal: AbortSignal) => {
      polls.push({ code: c, signal });
      const next = replies.length > 1 ? replies.shift()! : replies[0];
      if (next instanceof Error) throw next;
      return next;
    }),
  };
  return { api, polls };
}

function make(api: DeviceAuthApi, onTokens = vi.fn(() => ({ accepted: true })), nowStep = 1000) {
  let t = 0;
  const sleeps: number[] = [];
  const signIn = new DeviceSignIn(api, onTokens, {
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    now: () => (t += nowStep),
  });
  return { signIn, onTokens, sleeps };
}

let unhandled: unknown[];
const onUnhandled = (e: unknown) => unhandled.push(e);

beforeEach(() => {
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
  __resetDeviceSignInForTests();
});

afterEach(async () => {
  await new Promise((r) => setTimeout(r, 0));
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
});

describe("DeviceSignIn", () => {
  it("returns the code and link before the first poll, and cancel ends a sleeping loop at once", async () => {
    const { api, polls } = fakeApi([pending()]);
    const signIn = new DeviceSignIn(api, vi.fn(() => ({ accepted: true })), {
      sleep: () => new Promise<void>(() => {}), // never wakes on its own
      now: () => 0,
    });
    const code = await signIn.start();
    expect(code.user_code).toBe("ABCD1234");
    expect(code.verification_url).toBe("https://auth.trakt.tv/activate");
    expect(signIn.state()).toMatchObject({ status: "pending", userCode: "ABCD1234" });
    expect(polls).toHaveLength(0);
    signIn.cancel();
    await signIn.done;
    expect(signIn.state().status).toBe("failed");
  });

  it("waits while Trakt says pending, then hands over the tokens once", async () => {
    const { api, polls } = fakeApi([pending(), pending(), tokens()]);
    const { signIn, onTokens } = make(api);
    await signIn.start();
    await signIn.done;
    expect(polls).toHaveLength(3);
    expect(polls.every((p) => p.code === "DEVICE123")).toBe(true);
    expect(onTokens).toHaveBeenCalledTimes(1);
    expect(onTokens).toHaveBeenCalledWith({ access_token: "ACCESS1", refresh_token: "REFRESH1" });
    expect(signIn.state()).toEqual({ status: "approved" });
  });

  it("passes a save warning through to the approved state", async () => {
    const { api } = fakeApi([tokens()]);
    const { signIn } = make(api, vi.fn(() => ({ accepted: true, warning: "could not be saved" })));
    await signIn.start();
    await signIn.done;
    expect(signIn.state()).toEqual({ status: "approved", warning: "could not be saved" });
  });

  it("stops on a 400 that carries an OAuth error, naming only the error", async () => {
    const { api } = fakeApi([{ status: 400, body: '{"error":"invalid_client","error_description":"x"}' }]);
    const { signIn, onTokens } = make(api);
    await signIn.start();
    await signIn.done;
    expect(signIn.state()).toMatchObject({ status: "failed" });
    expect((signIn.state() as { message: string }).message).toContain("invalid_client");
    expect(onTokens).not.toHaveBeenCalled();
  });

  it("slows down by a second after a 429", async () => {
    const { api } = fakeApi([{ status: 429, body: "" }, tokens()]);
    const { signIn, sleeps } = make(api);
    await signIn.start();
    await signIn.done;
    expect(sleeps[0]).toBe(5000);
    expect(sleeps[1]).toBe(sleeps[0] + 1000);
    expect(signIn.state().status).toBe("approved");
  });

  it("ends as expired on 410 and denied on 418", async () => {
    for (const [status, expected] of [[410, "expired"], [418, "denied"]] as const) {
      const { api } = fakeApi([{ status, body: "" }]);
      const { signIn } = make(api);
      await signIn.start();
      await signIn.done;
      expect(signIn.state().status).toBe(expected);
    }
  });

  it("ends as failed on 404 and 409", async () => {
    for (const status of [404, 409]) {
      const { api } = fakeApi([{ status, body: "" }]);
      const { signIn } = make(api);
      await signIn.start();
      await signIn.done;
      expect(signIn.state().status).toBe("failed");
    }
  });

  it("gives up when the code expires while still pending", async () => {
    const { api, polls } = fakeApi([pending()]);
    const { signIn } = make(api, undefined, 60_000);
    await signIn.start();
    await signIn.done;
    expect(signIn.state().status).toBe("expired");
    expect(polls.length).toBeLessThan(12);
  });

  it("rides out a network error and a 503", async () => {
    const { api } = fakeApi([new Error("socket hang up"), { status: 503, body: "busy" }, tokens()]);
    const { signIn } = make(api);
    await signIn.start();
    await signIn.done;
    expect(signIn.state().status).toBe("approved");
  });

  it("fails with fixed text on a 200 it cannot read", async () => {
    const { api } = fakeApi([{ status: 200, body: "not json" }]);
    const { signIn, onTokens } = make(api);
    await signIn.start();
    await signIn.done;
    expect(signIn.state()).toEqual({ status: "failed", message: "Trakt returned an unreadable sign-in reply." });
    expect(onTokens).not.toHaveBeenCalled();
  });

  it("fails with fixed text when the tokens cannot be stored", async () => {
    const { api } = fakeApi([tokens("SENTINELA", "SENTINELR")]);
    const { signIn } = make(
      api,
      vi.fn(() => {
        throw new Error("boom SENTINELA");
      })
    );
    await signIn.start();
    await signIn.done;
    expect(signIn.state()).toEqual({ status: "failed", message: "Signed in, but the tokens could not be stored." });
  });

  it("fails when a newer pair replaced the sign-in before it could be saved", async () => {
    const { api } = fakeApi([tokens()]);
    const { signIn } = make(api, vi.fn(() => ({ accepted: false })));
    await signIn.start();
    await signIn.done;
    expect(signIn.state().status).toBe("failed");
  });

  it("rejects start() with a scrubbed error when the code request fails, and still settles", async () => {
    const api: DeviceAuthApi = {
      requestDeviceCode: vi.fn(async () => {
        throw Object.assign(new Error("Request failed"), { config: { headers: { Authorization: "Bearer SENTINEL" } } });
      }),
      pollDeviceToken: vi.fn(),
    };
    const { signIn } = make(api);
    const err = await signIn.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain("SENTINEL");
    await signIn.done;
    expect(signIn.state().status).toBe("failed");
  });

  it("rejects start() on a malformed code reply", async () => {
    const { api } = fakeApi([pending()], { ...CODE, user_code: "" });
    const { signIn } = make(api);
    await expect(signIn.start()).rejects.toThrow();
    await signIn.done;
    expect(signIn.state().status).toBe("failed");
  });

  it("aborts the poll in flight on cancel and never hands over tokens", async () => {
    let answer!: (r: { status: number; body: string }) => void;
    let seen!: AbortSignal;
    const api: DeviceAuthApi = {
      requestDeviceCode: vi.fn(async () => CODE),
      pollDeviceToken: vi.fn(
        (_c: string, signal: AbortSignal) =>
          new Promise<{ status: number; body: string }>((res) => {
            seen = signal;
            answer = res;
          })
      ),
    };
    const { signIn, onTokens } = make(api);
    await signIn.start();
    await vi.waitFor(() => expect(seen).toBeDefined());
    signIn.cancel();
    expect(seen.aborted).toBe(true);
    answer(tokens());
    await signIn.done;
    expect(onTokens).not.toHaveBeenCalled();
  });
});

describe("the active sign-in", () => {
  it("replacing it cancels the previous one", async () => {
    const { api: apiA, polls } = fakeApi([pending()]);
    const a = make(apiA).signIn;
    const b = make(fakeApi([pending()]).api).signIn;
    replaceActiveSignIn(a);
    await a.start();
    replaceActiveSignIn(b);
    await a.done;
    expect(getActiveSignIn()).toBe(b);
    expect(a.state().status).toBe("failed");
    expect(polls.length).toBeLessThan(3);
    __resetDeviceSignInForTests();
    await b.done;
  });
});

describe("hardening", () => {
  it("rejects start() when cancelled while the code was being requested", async () => {
    let release!: () => void;
    const api: DeviceAuthApi = {
      requestDeviceCode: vi.fn(() => new Promise<TraktDeviceCode>((res) => (release = () => res(CODE)))),
      pollDeviceToken: vi.fn(async () => pending() as { status: number; body: string }),
    };
    const { signIn } = make(api);
    const started = signIn.start();
    signIn.cancel();
    release();
    await expect(started).rejects.toThrow(/newer Trakt sign-in/);
    await signIn.done;
    expect(api.pollDeviceToken).not.toHaveBeenCalled();
  });

  it("keeps the poll interval between 1 and 60 seconds and the expiry at most 30 minutes", async () => {
    for (const [interval, expected] of [[0.001, 1000], [1e6, 60_000]] as const) {
      const { api } = fakeApi([tokens()], { ...CODE, interval });
      const { signIn, sleeps } = make(api);
      await signIn.start();
      await signIn.done;
      expect(sleeps[0]).toBe(expected);
    }
    const { api } = fakeApi([pending()], { ...CODE, expires_in: 1e308 });
    const signIn = new DeviceSignIn(api, vi.fn(() => ({ accepted: true })), { sleep: async () => {}, now: () => 0 });
    await signIn.start();
    const state = signIn.state() as { expiresAt: number };
    expect(state.expiresAt).toBe(30 * 60 * 1000);
    signIn.cancel();
    await signIn.done;
  });

  it("refuses a code reply with an odd user code or a link outside trakt.tv", async () => {
    for (const bad of [
      { user_code: "<b>click</b>" },
      { verification_url: "https://evil.example/activate" },
      { verification_url: "https://trakt.tv.evil.example/activate" },
      { verification_url: "https://eviltrakt.tv/activate" },
      { verification_url: "http://auth.trakt.tv/activate" },
    ]) {
      const { api } = fakeApi([pending()], { ...CODE, ...bad });
      const { signIn } = make(api);
      await expect(signIn.start()).rejects.toThrow(/unreadable code/);
      await signIn.done;
    }
    for (const good of ["https://trakt.tv/activate", "https://auth.trakt.tv/activate"]) {
      const { api } = fakeApi([tokens()], { ...CODE, verification_url: good });
      const { signIn } = make(api);
      await expect(signIn.start()).resolves.toMatchObject({ verification_url: good });
      await signIn.done;
    }
  });

  it("does not keep the process alive while it waits between polls", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const handle = realSetTimeout(fn, 0);
      return Object.assign(handle, { unref: () => (unref(ms), handle) });
    }) as typeof setTimeout);
    try {
      const { api } = fakeApi([tokens()]);
      const signIn = new DeviceSignIn(api, vi.fn(() => ({ accepted: true })));
      await signIn.start();
      await signIn.done;
      expect(unref).toHaveBeenCalledWith(5000);
    } finally {
      spy.mockRestore();
    }
  });
});
