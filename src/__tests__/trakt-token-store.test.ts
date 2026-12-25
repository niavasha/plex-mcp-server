import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  TraktTokenStore,
  TokenHolder,
  getTokenHolder,
  isValidToken,
  __resetTokenHoldersForTests,
} from "../trakt/token-store.js";
import { TraktRequestError } from "../trakt/errors.js";
import type { StoredTokens, TokenPersistence } from "../trakt/types.js";

let dir: string;
let file: string;
let errSpy: MockInstance<typeof console.error>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "trakt-store-"));
  // A sub-folder the store must create itself, so the mode-700 check can fail.
  file = path.join(dir, "cfg", "trakt.env");
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  __resetTokenHoldersForTests();
});

afterEach(() => {
  errSpy.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const errText = () => errSpy.mock.calls.map((c) => c.join(" ")).join("\n");

/** In-memory store, so holder tests control exactly what "disk" holds. */
function memStore(initial: StoredTokens | null = null, opts: { failWrite?: boolean } = {}) {
  let disk = initial;
  const store: TokenPersistence & { disk: () => StoredTokens | null; writes: StoredTokens[] } = {
    path: "/mem/trakt.env",
    writes: [],
    read: () => (disk ? { ...disk } : null),
    write: (t) => {
      if (opts.failWrite) throw new Error("EACCES: permission denied, open '/mem/trakt.env'");
      store.writes.push({ ...t });
      disk = { ...t };
    },
    disk: () => disk,
  };
  return store;
}

describe("TraktTokenStore", () => {
  it("defaults to ~/.config/plex-mcp-server/trakt.env", () => {
    expect(TraktTokenStore.defaultPath({})).toBe(
      path.join(os.homedir(), ".config", "plex-mcp-server", "trakt.env")
    );
  });

  it("uses TRAKT_TOKEN_FILE when set", () => {
    expect(TraktTokenStore.defaultPath({ TRAKT_TOKEN_FILE: "/x/y.env" })).toBe("/x/y.env");
  });

  it("reads a missing file as null, without warning", () => {
    expect(new TraktTokenStore(file).read()).toBeNull();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("writes the exact env-style text and reads it back", () => {
    const store = new TraktTokenStore(file);
    store.write({ accessToken: "A1", refreshToken: "R1", generation: 1 });
    expect(fs.readFileSync(file, "utf8")).toBe(
      "TRAKT_ACCESS_TOKEN=A1\nTRAKT_REFRESH_TOKEN=R1\nTRAKT_TOKEN_GENERATION=1\n"
    );
    expect(store.read()).toEqual({ accessToken: "A1", refreshToken: "R1", generation: 1 });
  });

  it.skipIf(process.platform === "win32")("creates the file with mode 600 in a folder it creates with mode 700", () => {
    new TraktTokenStore(file).write({ accessToken: "A1", refreshToken: "R1", generation: 1 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("leaves only trakt.env in the folder, and a second write replaces the first", () => {
    const store = new TraktTokenStore(file);
    store.write({ accessToken: "A1", refreshToken: "R1", generation: 1 });
    store.write({ accessToken: "A2", refreshToken: "R2", generation: 2 });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["trakt.env"]);
    expect(store.read()).toEqual({ accessToken: "A2", refreshToken: "R2", generation: 2 });
  });

  it("removes its temporary file when the rename fails", () => {
    fs.mkdirSync(path.join(file, "child"), { recursive: true }); // a non-empty folder at the target: rename fails
    expect(() =>
      new TraktTokenStore(file).write({ accessToken: "A1", refreshToken: "R1", generation: 1 })
    ).toThrow();
    expect(fs.readdirSync(path.dirname(file))).toEqual(["trakt.env"]);
  });

  it("reads a file without the counter as generation 0", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "TRAKT_ACCESS_TOKEN=A1\nTRAKT_REFRESH_TOKEN=R1\n", { mode: 0o600 });
    expect(new TraktTokenStore(file).read()).toEqual({ accessToken: "A1", refreshToken: "R1", generation: 0 });
  });

  it("treats a file missing the refresh token as absent, warning once with the path but not the token", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "TRAKT_ACCESS_TOKEN=SECRETA1\n", { mode: 0o600 });
    const store = new TraktTokenStore(file);
    expect(store.read()).toBeNull();
    expect(store.read()).toBeNull();
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errText()).toContain(file);
    expect(errText()).not.toContain("SECRETA1");
  });

  it("ignores a symlink at the token path, warning once with the path", () => {
    const real = path.join(dir, "elsewhere.env");
    fs.writeFileSync(real, "TRAKT_ACCESS_TOKEN=A1\nTRAKT_REFRESH_TOKEN=R1\n", { mode: 0o600 });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.symlinkSync(real, file);
    const store = new TraktTokenStore(file);
    expect(store.read()).toBeNull();
    expect(store.read()).toBeNull();
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errText()).toContain(file);
  });

  it("ignores a folder at the token path, warning once with the path", () => {
    fs.mkdirSync(file, { recursive: true });
    expect(new TraktTokenStore(file).read()).toBeNull();
    expect(errText()).toContain(file);
  });

  it.skipIf(process.platform === "win32")(
    "warns once when the file is readable by group or others, without printing tokens",
    () => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, "TRAKT_ACCESS_TOKEN=SECRETA1\nTRAKT_REFRESH_TOKEN=SECRETR1\n");
      fs.chmodSync(file, 0o644);
      const store = new TraktTokenStore(file);
      expect(store.read()?.accessToken).toBe("SECRETA1");
      store.read();
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errText()).toContain(file);
      expect(errText()).not.toMatch(/SECRET/);
    }
  );

  it("refuses to write a token that could inject another line", () => {
    const store = new TraktTokenStore(file);
    expect(() => store.write({ accessToken: "bad\nTRAKT_X=1", refreshToken: "R1", generation: 1 })).toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a token file that other users can write, warning once with the path",
    () => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, "TRAKT_ACCESS_TOKEN=PLANTED\nTRAKT_REFRESH_TOKEN=PLANTEDR\n");
      fs.chmodSync(file, 0o666);
      const store = new TraktTokenStore(file);
      expect(store.read()).toBeNull();
      store.read();
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errText()).toContain(file);
      expect(errText()).not.toContain("PLANTED");
    }
  );

  it("treats an absurd generation as unreadable, and refuses to write one", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "TRAKT_ACCESS_TOKEN=A1\nTRAKT_REFRESH_TOKEN=R1\nTRAKT_TOKEN_GENERATION=9007199254740991\n", {
      mode: 0o600,
    });
    const store = new TraktTokenStore(file);
    expect(store.read()).toBeNull();
    expect(() => store.write({ accessToken: "A2", refreshToken: "R2", generation: 9007199254740991 })).toThrow();
  });

  it.skipIf(process.platform === "win32")("does not hang on a named pipe at the token path", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      execFileSync("mkfifo", [file]);
    } catch {
      return; // no mkfifo on this system: nothing to check
    }
    expect(new TraktTokenStore(file).read()).toBeNull();
    expect(errText()).toContain("not a regular file");
  });
});

describe("isValidToken", () => {
  it("accepts Trakt-style tokens and rejects empty or unsafe values", () => {
    expect(isValidToken("abcDEF012_-")).toBe(true);
    expect(isValidToken("")).toBe(false);
    expect(isValidToken("a b")).toBe(false);
    expect(isValidToken("a\nb")).toBe(false);
    expect(isValidToken(undefined)).toBe(false);
  });
});

describe("TokenHolder", () => {
  it("is shared: getTokenHolder returns one instance per path", () => {
    expect(getTokenHolder(file, {})).toBe(getTokenHolder(file, {}));
    expect(getTokenHolder(file, {})).not.toBe(getTokenHolder(file + ".other", {}));
  });

  it("uses the environment seed when the store is empty", () => {
    const holder = new TokenHolder(memStore(), { accessToken: "ENVA", refreshToken: "ENVR" });
    expect(holder.ensureLoaded()?.accessToken).toBe("ENVA");
  });

  it("can refresh from an environment refresh token on its own", async () => {
    const holder = new TokenHolder(memStore(), { refreshToken: "ENVR" });
    const post = vi.fn().mockResolvedValue({ access_token: "A1", refresh_token: "R1" });
    await holder.refresh(post);
    expect(post).toHaveBeenCalledWith("ENVR");
    expect(holder.current()?.accessToken).toBe("A1");
  });

  it("numbers a pair after a newer one another process saved, even if this holder never loaded it", () => {
    const store = memStore({ accessToken: "A3", refreshToken: "R3", generation: 3 });
    const holder = new TokenHolder(store, {});
    holder.ensureLoaded();
    store.write({ accessToken: "A5", refreshToken: "R5", generation: 5 }); // saved elsewhere, not yet loaded here
    holder.accept({ accessToken: "A6", refreshToken: "R6" }, holder.generation);
    expect(store.disk()?.generation).toBe(6);
  });

  it("prefers the file over the environment, even a file with no counter", () => {
    const holder = new TokenHolder(memStore({ accessToken: "A1", refreshToken: "R1", generation: 0 }), {
      accessToken: "ENVA",
      refreshToken: "ENVR",
    });
    expect(holder.ensureLoaded()?.accessToken).toBe("A1");
  });

  it("adopts a higher generation written by someone else", () => {
    const store = memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 });
    const holder = new TokenHolder(store, {});
    holder.ensureLoaded();
    store.write({ accessToken: "A2", refreshToken: "R2", generation: 2 });
    expect(holder.ensureLoaded()?.accessToken).toBe("A2");
  });

  it("saves the first pair as generation 1", () => {
    const store = memStore();
    const holder = new TokenHolder(store, { accessToken: "ENVA", refreshToken: "ENVR" });
    const gen = holder.ensureLoaded()!.generation;
    expect(holder.accept({ accessToken: "A1", refreshToken: "R1" }, gen)).toEqual({ accepted: true });
    expect(store.disk()?.generation).toBe(1);
  });

  it("rejects a pair based on an old generation", () => {
    const holder = new TokenHolder(memStore({ accessToken: "A2", refreshToken: "R2", generation: 2 }), {});
    holder.ensureLoaded();
    expect(holder.accept({ accessToken: "OLD", refreshToken: "OLDR" }, 0).accepted).toBe(false);
    expect(holder.current()?.accessToken).toBe("A2");
  });

  it("accepts a new pair, bumps the generation and writes it", () => {
    const store = memStore({ accessToken: "A1", refreshToken: "R1", generation: 4 });
    const holder = new TokenHolder(store, {});
    holder.ensureLoaded();
    expect(holder.accept({ accessToken: "A2", refreshToken: "R2" }, 4)).toEqual({ accepted: true });
    expect(store.disk()).toEqual({ accessToken: "A2", refreshToken: "R2", generation: 5 });
  });

  it("keeps a new pair in memory when the write fails, with a warning that has no path or token", () => {
    const store = memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 }, { failWrite: true });
    const holder = new TokenHolder(store, {});
    holder.ensureLoaded();
    const result = holder.accept({ accessToken: "NEWA", refreshToken: "NEWR" }, 1);
    expect(result.accepted).toBe(true);
    expect(result.warning).toMatch(/could not be saved/i);
    expect(result.warning).not.toContain("NEWA");
    expect(result.warning).not.toContain("/mem/");
    expect(holder.current()?.accessToken).toBe("NEWA");
    expect(holder.ensureLoaded()?.accessToken).toBe("NEWA");
  });

  describe("refresh", () => {
    const ok = (a: string, r: string) => vi.fn().mockResolvedValue({ access_token: a, refresh_token: r });

    it("makes one request for concurrent callers", async () => {
      const store = memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 });
      const holder = new TokenHolder(store, {});
      holder.ensureLoaded();
      let release!: () => void;
      const post = vi.fn(
        () =>
          new Promise<{ access_token: string; refresh_token: string }>((res) => {
            release = () => res({ access_token: "A2", refresh_token: "R2" });
          })
      );
      const a = holder.refresh(post);
      const b = holder.refresh(post);
      await Promise.resolve();
      release();
      await Promise.all([a, b]);
      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith("R1");
      expect(store.disk()).toEqual({ accessToken: "A2", refreshToken: "R2", generation: 2 });
    });

    it("tries again after a failed refresh", async () => {
      const holder = new TokenHolder(memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 }), {});
      holder.ensureLoaded();
      const post = vi
        .fn()
        .mockRejectedValueOnce(new TraktRequestError("timeout", undefined))
        .mockResolvedValueOnce({ access_token: "A2", refresh_token: "R2" });
      await expect(holder.refresh(post)).rejects.toThrow();
      await holder.refresh(post);
      expect(post).toHaveBeenCalledTimes(2);
      expect(holder.current()?.accessToken).toBe("A2");
    });

    it("adopts a newer pair from the store without a request", async () => {
      const store = memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 });
      const holder = new TokenHolder(store, {});
      holder.ensureLoaded();
      store.write({ accessToken: "A9", refreshToken: "R9", generation: 9 });
      const post = ok("X", "Y");
      await holder.refresh(post);
      expect(post).not.toHaveBeenCalled();
      expect(holder.current()?.accessToken).toBe("A9");
    });

    it("asks for sign-in when there is no refresh token", async () => {
      const holder = new TokenHolder(memStore(), {});
      await expect(holder.refresh(ok("X", "Y"))).rejects.toThrow(/Run trakt_authenticate/);
    });

    it("on invalid_grant with nothing newer on disk, asks for sign-in and changes neither file nor memory", async () => {
      const store = memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 });
      const holder = new TokenHolder(store, {});
      holder.ensureLoaded();
      const post = vi.fn().mockRejectedValue(new TraktRequestError("refresh rejected", 400, "invalid_grant"));
      await expect(holder.refresh(post)).rejects.toThrow(/expired\. Run trakt_authenticate/);
      expect(store.writes).toHaveLength(0);
      expect(holder.current()).toEqual({ accessToken: "A1", refreshToken: "R1", generation: 1 });
    });

    it("on invalid_grant, adopts a newer pair another process wrote meanwhile", async () => {
      const store = memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 });
      const holder = new TokenHolder(store, {});
      holder.ensureLoaded();
      const post = vi.fn(async () => {
        store.write({ accessToken: "A2", refreshToken: "R2", generation: 2 });
        throw new TraktRequestError("refresh rejected", 400, "invalid_grant");
      });
      await holder.refresh(post);
      expect(post).toHaveBeenCalledTimes(1);
      expect(holder.current()?.accessToken).toBe("A2");
    });

    it("on invalid_grant, keeps a newer pair this process already loaded during the refresh", async () => {
      const store = memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 });
      const holder = new TokenHolder(store, {});
      holder.ensureLoaded();
      const post = vi.fn(async () => {
        store.write({ accessToken: "A2", refreshToken: "R2", generation: 2 }); // another process refreshed
        holder.ensureLoaded(); // a parallel request in this process picked it up
        throw new TraktRequestError("refresh rejected", 400, "invalid_grant");
      });
      await expect(holder.refresh(post)).resolves.toBeUndefined();
      expect(holder.current()?.accessToken).toBe("A2");
    });

    it("on a rate-limited refresh, says to try again rather than sign in again", async () => {
      const holder = new TokenHolder(memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 }), {});
      holder.ensureLoaded();
      const post = vi.fn().mockRejectedValue(new TraktRequestError("Trakt request failed (HTTP 429)", 429));
      const err = (await holder.refresh(post).catch((e: unknown) => e)) as Error;
      expect(err.message).toMatch(/busy|try again/i);
      expect(err.message).not.toMatch(/trakt_authenticate/);
    });

    it("reports a lost reply without retrying", async () => {
      const holder = new TokenHolder(memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 }), {});
      holder.ensureLoaded();
      const post = vi.fn().mockRejectedValue(new TraktRequestError("timeout", undefined));
      await expect(holder.refresh(post)).rejects.toThrow(/did not answer the token refresh/);
      expect(post).toHaveBeenCalledTimes(1);
    });

    it("rejects an unreadable token pair from Trakt and keeps the old one", async () => {
      const holder = new TokenHolder(memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 }), {});
      holder.ensureLoaded();
      await expect(holder.refresh(ok("", "R2"))).rejects.toThrow(/unreadable/);
      expect(holder.current()?.accessToken).toBe("A1");
    });

    it("logs a failed save without the token, and still uses the new pair", async () => {
      const holder = new TokenHolder(
        memStore({ accessToken: "A1", refreshToken: "R1", generation: 1 }, { failWrite: true }),
        {}
      );
      holder.ensureLoaded();
      await holder.refresh(ok("NEWACCESS", "NEWREFRESH"));
      expect(holder.current()?.accessToken).toBe("NEWACCESS");
      expect(errSpy).toHaveBeenCalled();
      expect(errText()).not.toMatch(/NEWACCESS|NEWREFRESH/);
    });
  });
});
