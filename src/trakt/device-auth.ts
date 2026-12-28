/**
 * Trakt device-code sign-in, run in the background.
 *
 * `trakt_authenticate` cannot wait for the user to approve a code: MCP clients
 * give up on a tool call after 60 seconds by default. So `start()` returns the
 * code and link at once, and a loop keeps asking Trakt whether the code has
 * been approved, following Trakt's device-token contract:
 *   400 with no body = still waiting; 400 with a body = OAuth error;
 *   404 bad code; 409 already used; 410 expired; 418 denied; 429 slow down.
 * The loop never rejects (nothing in the server handles unhandled rejections),
 * and `done` always resolves.
 */

import type { TraktDeviceCode } from "./types.js";
import { TraktRequestError } from "./errors.js";
import { isValidToken } from "./token-store.js";
// Its timer is unref'd, so a pending sign-in never keeps a stdio server alive.
import { unrefSleep as defaultSleep } from "../shared/utils.js";

const MIN_INTERVAL_S = 1;
const MAX_INTERVAL_S = 60;
const MAX_EXPIRES_S = 30 * 60;

export interface DeviceAuthApi {
  requestDeviceCode(): Promise<TraktDeviceCode>;
  pollDeviceToken(code: string, signal: AbortSignal): Promise<{ status: number; body: string }>;
}

export type DeviceSignInState =
  | { status: "starting" }
  | { status: "pending"; userCode: string; verificationUrl: string; expiresAt: number }
  | { status: "approved"; warning?: string }
  | { status: "denied" | "expired" | "failed"; message: string };

type TokenReply = { access_token: string; refresh_token: string };
type OnTokens = (tokens: TokenReply) => { accepted: boolean; warning?: string };

const SLOW_DOWN_MS = 1000;
const CANCELLED = "Cancelled: a newer Trakt sign-in was started.";

/** The link goes into tool output, so it must be Trakt's own https page. */
function isTraktLink(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (url.hostname === "trakt.tv" || url.hostname.endsWith(".trakt.tv"));
  } catch {
    return false;
  }
}

function isDeviceCode(value: unknown): value is TraktDeviceCode {
  const v = value as Partial<TraktDeviceCode> | null;
  return (
    !!v &&
    typeof v.device_code === "string" && v.device_code.length > 0 &&
    typeof v.user_code === "string" && /^[A-Za-z0-9-]{4,16}$/.test(v.user_code) &&
    isTraktLink(v.verification_url) &&
    typeof v.expires_in === "number" && v.expires_in > 0 &&
    typeof v.interval === "number" && v.interval > 0
  );
}

function oauthErrorName(body: string): string {
  try {
    const name = (JSON.parse(body) as { error?: unknown }).error;
    return typeof name === "string" && /^[a-z_]{1,64}$/.test(name) ? name : "unknown error";
  } catch {
    return "unknown error";
  }
}

export class DeviceSignIn {
  readonly owner: object | undefined;
  readonly done: Promise<void>;

  private current: DeviceSignInState = { status: "starting" };
  private finished = false;
  private looping = false;
  private cancelled = false;
  private readonly abort = new AbortController();
  private readonly cancelSignal: Promise<void>;
  private resolveDone!: () => void;
  private wakeOnCancel!: () => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly api: DeviceAuthApi,
    private readonly onTokens: OnTokens,
    opts: { sleep?: (ms: number) => Promise<void>; now?: () => number; owner?: object } = {}
  ) {
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.owner = opts.owner;
    this.done = new Promise<void>((resolve) => (this.resolveDone = resolve));
    this.cancelSignal = new Promise<void>((resolve) => (this.wakeOnCancel = resolve));
  }

  state(): DeviceSignInState {
    return { ...this.current };
  }

  /** Ask Trakt for a code. Resolves with it at once; approval is checked in the background. */
  async start(): Promise<TraktDeviceCode> {
    let code: unknown;
    try {
      code = await this.api.requestDeviceCode();
    } catch (error) {
      // Only our own scrubbed error text goes on; a raw axios error can carry headers.
      const message =
        error instanceof TraktRequestError
          ? `Could not start Trakt sign-in: ${error.message}`
          : "Could not start Trakt sign-in: Trakt did not answer.";
      this.finish({ status: "failed", message });
      throw new Error(message);
    }
    if (!isDeviceCode(code)) {
      const message = "Could not start Trakt sign-in: Trakt returned an unreadable code.";
      this.finish({ status: "failed", message });
      throw new Error(message);
    }
    if (this.cancelled) {
      // A newer sign-in replaced this one while Trakt was answering: its code will never be checked.
      this.finish({ status: "failed", message: CANCELLED });
      throw new Error(CANCELLED);
    }
    // Bound what Trakt sent: a tiny interval would poll in a tight loop, a huge expiry never ends.
    const bounded: TraktDeviceCode = {
      ...code,
      interval: Math.min(MAX_INTERVAL_S, Math.max(MIN_INTERVAL_S, code.interval)),
      expires_in: Math.min(MAX_EXPIRES_S, code.expires_in),
    };
    this.current = {
      status: "pending",
      userCode: bounded.user_code,
      verificationUrl: bounded.verification_url,
      expiresAt: this.now() + bounded.expires_in * 1000,
    };
    this.looping = true;
    void this.loop(bounded);
    return bounded;
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.abort.abort();
    this.wakeOnCancel();
    if (!this.looping) this.finish({ status: "failed", message: CANCELLED });
  }

  private finish(state: DeviceSignInState): void {
    if (this.finished) return;
    this.finished = true;
    this.current = state;
    this.resolveDone();
  }

  private async loop(code: TraktDeviceCode): Promise<void> {
    const expiresAt = (this.current as { expiresAt: number }).expiresAt;
    let wait = code.interval * 1000;
    try {
      for (;;) {
        await Promise.race([this.sleep(wait), this.cancelSignal]);
        if (this.cancelled) return this.finish({ status: "failed", message: CANCELLED });
        if (this.now() >= expiresAt) {
          return this.finish({
            status: "expired",
            message: "The sign-in code expired before it was approved. Run trakt_authenticate again.",
          });
        }

        let reply: { status: number; body: string };
        try {
          reply = await this.api.pollDeviceToken(code.device_code, this.abort.signal);
        } catch {
          if (this.cancelled) return this.finish({ status: "failed", message: CANCELLED });
          wait += SLOW_DOWN_MS; // network error or timeout: back off and keep trying
          continue;
        }
        if (this.cancelled) return this.finish({ status: "failed", message: CANCELLED });

        const { status, body } = reply;
        if (status === 200) return this.approve(body);
        if (status === 400) {
          if (!body.trim()) continue; // still waiting for the user
          return this.finish({ status: "failed", message: `Trakt refused the sign-in (${oauthErrorName(body)}).` });
        }
        if (status === 429 || status >= 500) {
          wait += SLOW_DOWN_MS;
          continue;
        }
        if (status === 404) {
          return this.finish({ status: "failed", message: "Trakt did not recognise the sign-in code. Run trakt_authenticate again." });
        }
        if (status === 409) {
          return this.finish({ status: "failed", message: "This sign-in code was already used. Run trakt_authenticate again." });
        }
        if (status === 410) {
          return this.finish({ status: "expired", message: "The sign-in code expired. Run trakt_authenticate again." });
        }
        if (status === 418) {
          return this.finish({ status: "denied", message: "The sign-in was denied on Trakt." });
        }
        return this.finish({ status: "failed", message: `Unexpected reply from Trakt (HTTP ${status}).` });
      }
    } catch {
      this.finish({ status: "failed", message: "Trakt sign-in stopped unexpectedly." });
    }
  }

  private approve(body: string): void {
    let reply: Partial<TokenReply>;
    try {
      reply = JSON.parse(body) as Partial<TokenReply>;
    } catch {
      reply = {};
    }
    if (!isValidToken(reply.access_token) || !isValidToken(reply.refresh_token)) {
      return this.finish({ status: "failed", message: "Trakt returned an unreadable sign-in reply." });
    }
    let result: { accepted: boolean; warning?: string };
    try {
      result = this.onTokens({ access_token: reply.access_token, refresh_token: reply.refresh_token });
    } catch {
      return this.finish({ status: "failed", message: "Signed in, but the tokens could not be stored." });
    }
    if (!result.accepted) {
      return this.finish({
        status: "failed",
        message: "Signed in, but newer Trakt tokens replaced these before they were saved. Run trakt_authenticate again.",
      });
    }
    this.finish(result.warning ? { status: "approved", warning: result.warning } : { status: "approved" });
  }
}

let active: DeviceSignIn | null = null;

/** The one sign-in in progress for this process (shared by every HTTP session). */
export function getActiveSignIn(): DeviceSignIn | null {
  return active;
}

export function replaceActiveSignIn(next: DeviceSignIn): void {
  if (active && active !== next) active.cancel();
  active = next;
}

export function __resetDeviceSignInForTests(): void {
  active?.cancel();
  active = null;
}
