/**
 * Where the server keeps renewed Trakt tokens.
 *
 * Trakt refresh tokens work once, so a refreshed pair that lives only in memory
 * is lost on restart and the pair in the user's settings is already spent.
 * `TraktTokenStore` saves each new pair to a small env-style file the server
 * owns (default ~/.config/plex-mcp-server/trakt.env), and `TokenHolder` is the
 * one place in the process that owns the current pair: every TraktClient (one
 * per HTTP session, several calls at once via Promise.all) shares it, so only
 * one refresh runs at a time and a stale pair never replaces a newer one.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parse } from "dotenv";
import type { StoredTokens, TokenPersistence } from "./types.js";
import { TraktRequestError } from "./errors.js";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Far above any real count of refreshes; a larger value is a crafted file that would block every later save. */
const MAX_GENERATION = 1e12;

function isValidGeneration(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_GENERATION;
}

/** Trakt tokens are URL-safe strings; anything else could break the env file. */
export function isValidToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "error";
}

export class TraktTokenStore implements TokenPersistence {
  private readonly warned = new Set<string>();

  constructor(readonly path: string) {}

  static defaultPath(env: NodeJS.ProcessEnv = process.env): string {
    const override = env.TRAKT_TOKEN_FILE?.trim();
    return override || path.join(os.homedir(), ".config", "plex-mcp-server", "trakt.env");
  }

  /** Each problem is reported once: the store is read before every Trakt request. */
  private warnOnce(reason: string, message: string): void {
    if (this.warned.has(reason)) return;
    this.warned.add(reason);
    console.error(`Trakt token file ${this.path} ${message}`);
  }

  read(): StoredTokens | null {
    let fd: number;
    try {
      // O_NOFOLLOW: a symlink planted at the path is refused, not followed.
      // O_NONBLOCK: a named pipe at the path must not block the event loop on open.
      fd = fs.openSync(
        this.path,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
      );
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return null;
      if (code === "ELOOP") this.warnOnce("not-file", "is a symlink; it was ignored.");
      else this.warnOnce("open", `could not be opened (${code}); it was ignored.`);
      return null;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        this.warnOnce("not-file", "is not a regular file; it was ignored.");
        return null;
      }
      if (process.platform !== "win32") {
        // A file another user could have written is not trusted: they could plant their own tokens.
        if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
          this.warnOnce("owner", "is owned by another user; it was ignored.");
          return null;
        }
        if (stat.mode & 0o022) {
          this.warnOnce("writable", "can be changed by other users; it was ignored. Run chmod 600 on it.");
          return null;
        }
        if (stat.mode & 0o044) this.warnOnce("mode", "can be read by other users; run chmod 600 on it.");
      }
      const values = parse(fs.readFileSync(fd, "utf8"));
      const rawGeneration = values.TRAKT_TOKEN_GENERATION;
      const generation = rawGeneration === undefined ? 0 : Number(rawGeneration);
      if (
        !isValidToken(values.TRAKT_ACCESS_TOKEN) ||
        !isValidToken(values.TRAKT_REFRESH_TOKEN) ||
        !isValidGeneration(generation)
      ) {
        this.warnOnce("incomplete", "is incomplete or unreadable; it was ignored.");
        return null;
      }
      return {
        accessToken: values.TRAKT_ACCESS_TOKEN,
        refreshToken: values.TRAKT_REFRESH_TOKEN,
        generation,
      };
    } catch (error) {
      this.warnOnce("read", `could not be read (${errorCode(error)}); it was ignored.`);
      return null;
    } finally {
      fs.closeSync(fd);
    }
  }

  write(tokens: StoredTokens): void {
    if (
      !isValidToken(tokens.accessToken) ||
      !isValidToken(tokens.refreshToken) ||
      !isValidGeneration(tokens.generation)
    ) {
      throw new Error("Refusing to save an invalid Trakt token pair");
    }
    const dir = path.dirname(this.path);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, `.${path.basename(this.path)}.${process.pid}.${randomUUID()}.tmp`);
    const body =
      `TRAKT_ACCESS_TOKEN=${tokens.accessToken}\n` +
      `TRAKT_REFRESH_TOKEN=${tokens.refreshToken}\n` +
      `TRAKT_TOKEN_GENERATION=${tokens.generation}\n`;
    try {
      fs.writeFileSync(temp, body, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, this.path);
    } catch (error) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // already gone
      }
      throw error;
    }
  }
}

type TokenPair = { accessToken: string; refreshToken: string };
type RefreshReply = { access_token: string; refresh_token: string };

const SAVE_FAILED_WARNING =
  "The new Trakt tokens could not be saved, so you will need to sign in again after the server restarts.";

export class TokenHolder {
  private tokens: StoredTokens | null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly store: TokenPersistence | null,
    seed: { accessToken?: string; refreshToken?: string }
  ) {
    // Environment tokens sit below every saved pair (generation -1), so the file
    // wins even when it predates the generation counter (generation 0). A refresh
    // token on its own is enough: the first 401 refreshes it into a full pair.
    this.tokens =
      seed.accessToken || seed.refreshToken
        ? { accessToken: seed.accessToken ?? "", refreshToken: seed.refreshToken ?? "", generation: -1 }
        : null;
  }

  get generation(): number {
    return this.tokens?.generation ?? -1;
  }

  current(): StoredTokens | null {
    return this.tokens ? { ...this.tokens } : null;
  }

  /** Take the stored pair if memory is empty or the store holds a newer one. */
  ensureLoaded(): StoredTokens | null {
    this.adoptNewerFromStore(this.generation);
    return this.current();
  }

  /**
   * Store a pair that was obtained from the pair at generation `basedOn`. A pair
   * based on an older generation is refused: something newer already replaced it.
   */
  accept(pair: TokenPair, basedOn: number): { accepted: boolean; warning?: string } {
    if (basedOn < this.generation) return { accepted: false };
    const onDisk = this.store?.read()?.generation ?? -1;
    this.tokens = { ...pair, generation: Math.max(basedOn, onDisk, 0) + 1 };
    if (!this.store) return { accepted: true };
    try {
      this.store.write(this.tokens);
      return { accepted: true };
    } catch (error) {
      console.error(
        `Trakt: could not save new tokens to ${this.store.path} (${errorCode(error)}); ` +
          "they are kept in memory until the server stops."
      );
      return { accepted: true, warning: SAVE_FAILED_WARNING };
    }
  }

  /** Refresh once for everyone: callers that arrive mid-refresh share its result. */
  refresh(post: (refreshToken: string) => Promise<RefreshReply>): Promise<void> {
    if (!this.inFlight) {
      this.inFlight = this.runRefresh(post).finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async runRefresh(post: (refreshToken: string) => Promise<RefreshReply>): Promise<void> {
    const start = this.generation;
    if (this.adoptNewerFromStore(start)) return;

    const refreshToken = this.tokens?.refreshToken;
    if (!refreshToken) {
      throw new Error("Trakt sign-in required. Run trakt_authenticate to sign in.");
    }

    let reply: RefreshReply;
    try {
      reply = await post(refreshToken); // never retried: a refresh token works once
    } catch (error) {
      // A newer pair already reached memory while this refresh was in flight (a
      // parallel request loaded another process's save): this failure no longer matters.
      if (this.generation > start) return;
      if (error instanceof TraktRequestError && error.status === 429) {
        throw new Error("Trakt is busy (rate limited). Try the Trakt request again in a minute.");
      }
      if (error instanceof TraktRequestError && error.oauthError === "invalid_grant") {
        // Another process may have spent this token a moment ago and saved its pair.
        if (this.adoptNewerFromStore(start)) return;
        throw new Error("Trakt sign-in has expired. Run trakt_authenticate to sign in again.");
      }
      if (error instanceof TraktRequestError && error.status !== undefined && error.status < 500) {
        throw new Error(
          `Trakt rejected the token refresh (${error.oauthError ?? `HTTP ${error.status}`}). ` +
            "Run trakt_authenticate to sign in again."
        );
      }
      throw new Error(
        "Trakt did not answer the token refresh. If the next Trakt call fails, run trakt_authenticate."
      );
    }

    if (!isValidToken(reply?.access_token) || !isValidToken(reply?.refresh_token)) {
      throw new Error("Trakt returned an unreadable token refresh reply. Run trakt_authenticate to sign in again.");
    }
    this.accept({ accessToken: reply.access_token, refreshToken: reply.refresh_token }, start);
  }

  private adoptNewerFromStore(than: number): boolean {
    const stored = this.store?.read() ?? null;
    if (stored && stored.generation > than && stored.generation > this.generation) {
      this.tokens = stored;
      return true;
    }
    return false;
  }
}

const holders = new Map<string, TokenHolder>();

/** The process-wide holder for one token file. The seed is used only on first call. */
export function getTokenHolder(
  filePath: string,
  seed: { accessToken?: string; refreshToken?: string }
): TokenHolder {
  const key = path.resolve(filePath);
  let holder = holders.get(key);
  if (!holder) {
    holder = new TokenHolder(new TraktTokenStore(key), seed);
    holders.set(key, holder);
  }
  return holder;
}

export function __resetTokenHoldersForTests(): void {
  holders.clear();
}
