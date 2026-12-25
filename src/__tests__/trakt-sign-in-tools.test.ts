import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

// The device sign-in waits between polls; skip the real waits.
vi.mock("../shared/utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/utils.js")>()),
  sleep: vi.fn(async () => {}),
  unrefSleep: vi.fn(async () => {}),
}));

import { TraktMCPFunctions, __resetTraktNoticeForTests } from "../trakt/mcp-functions.js";
import { createTraktToolRegistry } from "../trakt/tool-registry.js";
import { TRAKT_TOOL_SCHEMAS } from "../trakt/tool-schemas.js";
import { TraktTokenStore, __resetTokenHoldersForTests } from "../trakt/token-store.js";
import { getActiveSignIn, __resetDeviceSignInForTests } from "../trakt/device-auth.js";
import { createPlexToolRegistry } from "../plex/tool-registry.js";
import type { PlexTools } from "../plex/tools.js";

const CODE = {
  device_code: "DEVICE123",
  user_code: "ABCD1234",
  verification_url: "https://auth.trakt.tv/activate",
  expires_in: 600,
  interval: 5,
};

type Poll = (signal: AbortSignal) => Promise<{ status: number; body: string }>;

/** Waits until cancelled: a sign-in that is still pending. */
const pendingPoll: Poll = (signal) =>
  new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));
const approvedPoll: Poll = async () => ({
  status: 200,
  body: JSON.stringify({ access_token: "NEWACCESS", refresh_token: "NEWREFRESH" }),
});

function fakeClient(poll: Poll) {
  return {
    requestDeviceCode: vi.fn(async () => CODE),
    pollDeviceToken: vi.fn((_code: string, signal: AbortSignal) => poll(signal)),
    getCurrentUser: vi.fn(async () => ({ username: "someone" })),
    testConnection: vi.fn(async () => ({
      success: true,
      user: { username: "someone", name: "Some One", vip: false, joined_at: "2020-01-01" },
    })),
    getConfig: () => ({ baseUrl: "https://api.trakt.tv", authUrl: "https://auth.trakt.tv", clientId: "CLIENT" }),
    ensureTokens: () => null,
  };
}

type Internals = { initializeTraktClient(): void; traktClient: unknown; tokenHolder: { generation: number; accept: Function } };
const internals = (t: TraktMCPFunctions) => t as unknown as Internals;

function functions(poll: Poll, transport: "stdio" | "http" = "stdio") {
  const t = new TraktMCPFunctions({} as never, { transport });
  internals(t).initializeTraktClient();
  internals(t).traktClient = fakeClient(poll);
  return t;
}

const SAVED = ["TRAKT_TOKEN_FILE", "TRAKT_CLIENT_ID", "TRAKT_CLIENT_SECRET", "TRAKT_REDIRECT_URI", "TRAKT_ACCESS_TOKEN", "TRAKT_REFRESH_TOKEN", "TRAKT_ALLOW_HTTP_SIGN_IN"];
let savedEnv: Record<string, string | undefined>;
let dir: string;
let tokenFile: string;
let errSpy: MockInstance<typeof console.error>;

beforeEach(() => {
  savedEnv = Object.fromEntries(SAVED.map((k) => [k, process.env[k]]));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "trakt-tools-"));
  tokenFile = path.join(dir, "trakt.env");
  process.env.TRAKT_TOKEN_FILE = tokenFile;
  process.env.TRAKT_CLIENT_ID = "CLIENT";
  process.env.TRAKT_ACCESS_TOKEN = "ACCESS-SENTINEL";
  process.env.TRAKT_REFRESH_TOKEN = "REFRESH-SENTINEL";
  delete process.env.TRAKT_CLIENT_SECRET;
  delete process.env.TRAKT_REDIRECT_URI;
  delete process.env.TRAKT_ALLOW_HTTP_SIGN_IN;
  __resetTokenHoldersForTests();
  __resetDeviceSignInForTests();
  __resetTraktNoticeForTests();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  __resetDeviceSignInForTests();
  errSpy.mockRestore();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const noSecrets = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const s of ["ACCESS-SENTINEL", "REFRESH-SENTINEL", "NEWACCESS", "NEWREFRESH"]) expect(text).not.toContain(s);
};

describe("Trakt setup", () => {
  it("starts with only TRAKT_CLIENT_ID", () => {
    const t = new TraktMCPFunctions({} as never);
    expect(() => internals(t).initializeTraktClient()).not.toThrow();
  });

  it("control: refuses to start without TRAKT_CLIENT_ID", () => {
    delete process.env.TRAKT_CLIENT_ID;
    const t = new TraktMCPFunctions({} as never);
    expect(() => internals(t).initializeTraktClient()).toThrow("TRAKT_CLIENT_ID environment variable is required");
  });

  it("says once per process that the client secret is no longer used", () => {
    process.env.TRAKT_CLIENT_SECRET = "OLD-SECRET";
    internals(new TraktMCPFunctions({} as never)).initializeTraktClient();
    internals(new TraktMCPFunctions({} as never)).initializeTraktClient();
    const notices = errSpy.mock.calls.filter((c) => /no longer used/.test(c.join(" ")));
    expect(notices).toHaveLength(1);
    expect(notices[0].join(" ")).not.toContain("OLD-SECRET");
  });

  it("prefers the token file over the environment", () => {
    new TraktTokenStore(tokenFile).write({ accessToken: "A1", refreshToken: "R1", generation: 1 });
    const t = new TraktMCPFunctions({} as never);
    internals(t).initializeTraktClient();
    const client = internals(t).traktClient as { ensureTokens(): { accessToken: string } | null };
    expect(client.ensureTokens()?.accessToken).toBe("A1");
  });

  it("control: uses the environment tokens when there is no file", () => {
    const t = new TraktMCPFunctions({} as never);
    internals(t).initializeTraktClient();
    const client = internals(t).traktClient as { ensureTokens(): { accessToken: string } | null };
    expect(client.ensureTokens()?.accessToken).toBe("ACCESS-SENTINEL");
  });
});

describe("trakt_authenticate and trakt_complete_auth", () => {
  it("returns the code and link, then reports pending, with no tokens anywhere", async () => {
    const t = functions(pendingPoll);
    const started = await t.traktAuthenticate();
    expect(started).toMatchObject({
      success: true,
      userCode: "ABCD1234",
      verificationUrl: "https://auth.trakt.tv/activate",
      expiresInSeconds: 600,
    });
    const status = await t.traktCompleteAuth();
    expect(status).toMatchObject({ status: "pending", userCode: "ABCD1234" });
    noSecrets(started);
    noSecrets(status);
  });

  it("reports approved with the username, saves the tokens, and returns no tokens", async () => {
    const t = functions(approvedPoll);
    await t.traktAuthenticate();
    await getActiveSignIn()!.done;
    const status = await t.traktCompleteAuth("ignored-old-code");
    expect(status).toMatchObject({ status: "approved", success: true, user: { username: "someone" } });
    expect(status.tokenFile).toBe(tokenFile);
    noSecrets(status);
    noSecrets(await t.traktGetAuthStatus());
    expect(new TraktTokenStore(tokenFile).read()).toEqual({ accessToken: "NEWACCESS", refreshToken: "NEWREFRESH", generation: 1 });
  });

  it("a refresh during the sign-in does not make the new pair get dropped", async () => {
    let approve!: () => void;
    const gate = new Promise<void>((r) => (approve = r));
    const t = functions(async () => {
      await gate;
      return approvedPoll(new AbortController().signal);
    });
    await t.traktAuthenticate();
    const holder = internals(t).tokenHolder;
    holder.accept({ accessToken: "REFRESHED", refreshToken: "REFRESHEDR" }, holder.generation); // a refresh lands
    approve();
    await getActiveSignIn()!.done;
    expect((await t.traktCompleteAuth()).status).toBe("approved");
    expect(new TraktTokenStore(tokenFile).read()).toMatchObject({ accessToken: "NEWACCESS", generation: 2 });
  });

  it("says there is nothing in progress before any sign-in", async () => {
    const t = functions(pendingPoll);
    expect(await t.traktCompleteAuth()).toMatchObject({ status: "none" });
  });

  it("approved with a save failure: warns, still approved, no tokens and no path", async () => {
    const blocker = path.join(dir, "not-a-folder");
    fs.writeFileSync(blocker, "");
    process.env.TRAKT_TOKEN_FILE = path.join(blocker, "trakt.env"); // its parent is a file: the write fails
    const t = functions(approvedPoll, "http");
    process.env.TRAKT_ALLOW_HTTP_SIGN_IN = "true";
    await t.traktAuthenticate();
    await getActiveSignIn()!.done;
    const status = await t.traktCompleteAuth();
    expect(status).toMatchObject({ status: "approved", success: true });
    expect(status.warning).toMatch(/could not be saved/);
    noSecrets(status);
    expect(JSON.stringify(status)).not.toContain(dir);
  });

  it("shows the code only to the session that started the sign-in", async () => {
    const a = functions(pendingPoll);
    const b = functions(pendingPoll);
    await a.traktAuthenticate();
    const fromB = await b.traktCompleteAuth();
    expect(fromB.status).toBe("pending");
    expect(JSON.stringify(fromB)).not.toContain("ABCD1234");
  });

  it("names the token file over stdio but not over HTTP", async () => {
    process.env.TRAKT_ALLOW_HTTP_SIGN_IN = "true";
    const http = functions(approvedPoll, "http");
    await http.traktAuthenticate();
    await getActiveSignIn()!.done;
    const status = await http.traktCompleteAuth();
    expect(status.status).toBe("approved");
    expect(status).not.toHaveProperty("tokenFile");
    expect(JSON.stringify(status)).not.toContain(dir);
  });

  it("does not let another session cancel a sign-in that is waiting for approval", async () => {
    const a = functions(pendingPoll);
    const b = functions(pendingPoll);
    await a.traktAuthenticate();
    const fromB = await b.traktAuthenticate();
    expect(fromB.success).toBe(false);
    expect(String(fromB.error)).toMatch(/another session/);
    expect(getActiveSignIn()?.owner).toBe(a);
    expect((await a.traktCompleteAuth()).status).toBe("pending");
  });

  it("lets the session that started a sign-in start it again", async () => {
    const a = functions(pendingPoll);
    await a.traktAuthenticate();
    const first = getActiveSignIn();
    expect((await a.traktAuthenticate()).success).toBe(true);
    expect(getActiveSignIn()).not.toBe(first);
    expect(getActiveSignIn()?.owner).toBe(a);
  });

  it("does not present another session's approval as this session's", async () => {
    const a = functions(approvedPoll);
    const b = functions(pendingPoll);
    await a.traktAuthenticate();
    await getActiveSignIn()!.done;
    const fromB = await b.traktCompleteAuth();
    expect(fromB).toMatchObject({ status: "approved", ownSignIn: false });
    expect(fromB).not.toHaveProperty("user");
    expect(fromB).not.toHaveProperty("tokenFile");
  });

  it("does not claim the tokens were saved when the save failed", async () => {
    const blocker = path.join(dir, "not-a-folder");
    fs.writeFileSync(blocker, "");
    process.env.TRAKT_TOKEN_FILE = path.join(blocker, "trakt.env");
    const t = functions(approvedPoll);
    await t.traktAuthenticate();
    await getActiveSignIn()!.done;
    const status = await t.traktCompleteAuth();
    expect(status.status).toBe("approved");
    expect(String(status.message)).not.toMatch(/saved and renewed/);
    expect(status).not.toHaveProperty("tokenFile");
  });
});

describe("hasTraktSignIn (used by get_recommendations)", () => {
  it("is true with only a token file, no environment tokens", () => {
    delete process.env.TRAKT_ACCESS_TOKEN;
    delete process.env.TRAKT_REFRESH_TOKEN;
    new TraktTokenStore(tokenFile).write({ accessToken: "A1", refreshToken: "R1", generation: 1 });
    expect(new TraktMCPFunctions({} as never).hasTraktSignIn()).toBe(true);
  });

  it("control: is false with no token file and no environment tokens", () => {
    delete process.env.TRAKT_ACCESS_TOKEN;
    delete process.env.TRAKT_REFRESH_TOKEN;
    expect(new TraktMCPFunctions({} as never).hasTraktSignIn()).toBe(false);
  });

  it("is false without TRAKT_CLIENT_ID", () => {
    delete process.env.TRAKT_CLIENT_ID;
    expect(new TraktMCPFunctions({} as never).hasTraktSignIn()).toBe(false);
  });

  it("decides whether get_recommendations uses Trakt, not the TRAKT_ACCESS_TOKEN variable", async () => {
    delete process.env.TRAKT_ACCESS_TOKEN;
    const getRecommendations = vi.fn(async () => ({ content: [{ type: "text", text: "{}" }] }));
    for (const signedIn of [true, false]) {
      const trakt = {
        hasTraktSignIn: vi.fn(() => signedIn),
        traktGetUserStats: vi.fn(async () => ({})),
        getWatchedMovieTitles: vi.fn(async () => [{ title: "Movie A", year: 2020, plays: 1 }]),
      };
      await createPlexToolRegistry({ getRecommendations } as unknown as PlexTools, { traktFunctions: trakt }).handle(
        "get_recommendations",
        { libraryKey: "1" }
      );
      expect(trakt.getWatchedMovieTitles).toHaveBeenCalledTimes(signedIn ? 1 : 0);
    }
  });
});

describe("sign-in over HTTP", () => {
  const call = (transport: "stdio" | "http", name: string) =>
    createTraktToolRegistry(functions(pendingPoll, transport), { transport }).handle(name, {});

  it("is refused without TRAKT_ALLOW_HTTP_SIGN_IN", async () => {
    for (const name of ["trakt_authenticate", "trakt_complete_auth"]) {
      const err = await call("http", name).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as Error).message).toContain("TRAKT_ALLOW_HTTP_SIGN_IN=true");
    }
  });

  it("is allowed with TRAKT_ALLOW_HTTP_SIGN_IN=true", async () => {
    process.env.TRAKT_ALLOW_HTTP_SIGN_IN = "true";
    await expect(call("http", "trakt_authenticate")).resolves.toHaveProperty("content");
  });

  it("control: is allowed over stdio", async () => {
    await expect(call("stdio", "trakt_authenticate")).resolves.toHaveProperty("content");
  });
});

describe("tool schemas", () => {
  const schema = (name: string) => TRAKT_TOOL_SCHEMAS.find((s) => s.name === name)!.inputSchema as {
    properties: Record<string, unknown>;
    required?: string[];
  };

  it("trakt_authenticate takes no arguments", () => {
    expect(schema("trakt_authenticate").properties).toEqual({});
  });

  it("trakt_complete_auth no longer requires a code", () => {
    expect(schema("trakt_complete_auth").required).toBeUndefined();
  });
});
