/**
 * Shared transport factory for MCP servers.
 * Supports stdio (default) and HTTP transports via --transport flag.
 *
 * Multi-session HTTP mode: each client connection gets its own
 * StreamableHTTPServerTransport backed by its own Server instance, keyed by
 * session ID. A single Server cannot back multiple transports — its
 * initialization state is per-connection — so sharing one across clients makes
 * the second client fail with "already initialized".
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CancelledNotificationSchema,
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { positiveIntFromEnv } from "./utils.js";

export type TransportMode = "stdio" | "http";

/** URL path the MCP endpoint is served on unless --path or MCP_PATH says otherwise. */
export const DEFAULT_MCP_PATH = "/mcp";

/** Fixed health-check path. The MCP path may not shadow it. */
const HEALTH_PATH = "/health";

/** Largest accepted JSON-RPC request body. Guards against memory exhaustion
 *  from an unauthenticated POST to the MCP path. */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Close a session after this long with no traffic. */
export const DEFAULT_SESSION_IDLE_MS = 300_000;

/** Ceiling on concurrent sessions. Each session holds a Server instance, so
 *  this bounds memory against a client that never reuses its session ID. */
export const DEFAULT_MAX_SESSIONS = 64;

/** How often the idle sweeper runs. */
export const SESSION_SWEEP_INTERVAL_MS = 30_000;

export class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds ${limit} bytes`);
    this.name = "BodyTooLargeError";
  }
}

export class SessionLimitError extends Error {
  constructor(limit: number) {
    super(`Maximum of ${limit} concurrent sessions reached`);
    this.name = "SessionLimitError";
  }
}

/**
 * Read a request body, refusing anything over `maxBytes`.
 *
 * Length is tracked in bytes across chunks rather than trusting
 * Content-Length, which a client controls and may understate.
 */
export function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        // Pause rather than destroy: the caller still needs the socket open
        // long enough to write a 413 the client can actually read.
        req.pause();
        reject(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** The subset of StreamableHTTPServerTransport the store depends on. */
interface SessionTransport {
  sessionId?: string;
  send(message: JSONRPCMessage): Promise<void>;
  onmessage?: StreamableHTTPServerTransport["onmessage"];
  close(): Promise<void>;
  onclose?: (() => void) | undefined;
}

/** A POST to a session whose response is still open. */
export interface OpenPost {
  res: TrackedResponse;
  /** Its requests that still await a reply, and were not cancelled. Undefined until the SDK accepts its first message. */
  requestIds?: Set<RequestId>;
}

/** The parts of a POST's response the store uses. */
type TrackedResponse = Pick<ServerResponse, "once" | "destroyed" | "headersSent" | "writableEnded" | "writeHead" | "end">;

interface SessionEntry {
  transport: SessionTransport;
  lastActivity: number;
  /** A session is never idle while one of these is still being read or awaits a reply. */
  openPosts: Set<OpenPost>;
}

/**
 * The SDK drops unfinished JSON response streams when a session closes. Finish
 * those POSTs here. The request handler or the SDK writes every other response.
 */
function answerOrphanedPosts(entry: SessionEntry): void {
  for (const { res, requestIds } of entry.openPosts) {
    // An accepted POST with every reply handed off already belongs to the SDK's
    // HTTP writer, even during the gap before it writes the response headers.
    if (!requestIds?.size || res.destroyed || res.headersSent || res.writableEnded) continue;
    sendRpcError(res, 404, -32001, "Session not found or expired");
  }
}

export interface SessionStoreOptions {
  maxSessions?: number;
  idleTimeoutMs?: number;
  /** Injectable clock — keeps idle-expiry behaviour testable. */
  now?: () => number;
}

/**
 * Tracks live HTTP sessions and expires idle ones.
 *
 * A single sweeper timer scans the map rather than one timer per session:
 * per-session timers leak whenever a session is dropped by a path that does
 * not own its timer.
 */
export class SessionStore {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(options: SessionStoreOptions = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SESSION_IDLE_MS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.sessions.size;
  }

  isFull(): boolean {
    return this.sessions.size >= this.maxSessions;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  /** Register a session. Throws SessionLimitError when at capacity. */
  add(transport: SessionTransport): void {
    const id = transport.sessionId;
    if (!id) throw new Error("Cannot register a transport with no session ID");
    if (!this.sessions.has(id) && this.isFull()) {
      throw new SessionLimitError(this.maxSessions);
    }
    this.sessions.set(id, { transport, lastActivity: this.now(), openPosts: new Set() });
  }

  /** Look up a session, recording the lookup as activity. */
  get(id: string): SessionTransport | undefined {
    const entry = this.sessions.get(id);
    if (!entry) return undefined;
    entry.lastActivity = this.now();
    return entry.transport;
  }

  /**
   * Keeps a session from expiring while a POST to it runs, and records its end as activity.
   * A request can run longer than the idle timeout, a large export for instance, and the
   * sweeper used to close its session under it. Call it before the first await of the
   * request, so the response cannot close before the listener is attached, then pass the
   * returned POST to recordMessage() as the SDK accepts messages. Unknown sessions are ignored.
   */
  trackRequest(id: string, res: TrackedResponse): OpenPost | undefined {
    const entry = this.sessions.get(id);
    if (!entry) return undefined;
    const post: OpenPost = { res };
    entry.openPosts.add(post);
    res.once("close", () => {
      if (!res.writableEnded) {
        // A dropped POST abandons only its own unfinished requests. Tell the SDK to
        // abort their handlers and finish the batch so it can release its stream.
        for (const requestId of post.requestIds ?? []) {
          entry.transport.onmessage?.({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId, reason: "HTTP client disconnected" },
          });
          this.answerCancelled(entry, post, requestId);
        }
      }
      entry.openPosts.delete(post);
      entry.lastActivity = this.now();
    });
    return post;
  }

  /** Track only messages the HTTP transport accepted and dispatched to this session. */
  recordMessage(id: string, post: OpenPost | undefined, message: JSONRPCMessage): void {
    const entry = this.sessions.get(id);
    if (!entry || !post) return;
    post.requestIds ??= new Set();
    if (isJSONRPCRequest(message)) {
      post.requestIds.add(message.id);
      return;
    }
    if (!isJSONRPCNotification(message) || message.method !== "notifications/cancelled") return;
    const cancel = CancelledNotificationSchema.safeParse(message);
    if (!cancel.success || cancel.data.params.requestId === undefined) return;
    const requestId = cancel.data.params.requestId;
    for (const open of entry.openPosts) {
      if (open.requestIds?.has(requestId)) this.answerCancelled(entry, open, requestId);
    }
  }

  /**
   * Records that the server replied to a request, so a later cancellation of it is not
   * answered a second time. Counts as activity when a POST still awaited the request: its
   * response is still being written. Unknown sessions are ignored.
   */
  recordReply(id: string, requestId: RequestId): OpenPost | undefined {
    const entry = this.sessions.get(id);
    if (!entry) return;
    for (const open of entry.openPosts) {
      if (open.requestIds?.delete(requestId)) {
        entry.lastActivity = this.now();
        return open;
      }
    }
  }

  private answerCancelled(entry: SessionEntry, post: OpenPost, requestId: RequestId): void {
    post.requestIds?.delete(requestId);
    // -32800 is the code the Language Server Protocol gives a cancelled request; MCP has none.
    const error = { code: -32800, message: "Request cancelled" };
    entry.transport.send({ jsonrpc: "2.0", id: requestId, error }).catch((cause) => {
      // The client chose the request id: log it as an argument, not in the format string, without
      // line breaks. The session id is the transport's own, not the client's header.
      const loggable = String(requestId).replace(/[\r\n]/g, " ");
      console.error("Session %s: could not answer cancelled request %s:", entry.transport.sessionId, loggable, cause);
      endFailedReply(post.res);
    });
  }

  private isBusy(entry: SessionEntry): boolean {
    for (const post of entry.openPosts) {
      if (post.requestIds === undefined || post.requestIds.size > 0) return true;
    }
    return false;
  }

  close(id: string): void {
    const entry = this.sessions.get(id);
    if (!entry) return;

    // Deleted first: the transport's own close path fires onclose, which re-enters
    // here and finds nothing. onclose stays attached, as it is also the only route
    // to the Server's onclose, where per-session cleanup hangs.
    this.sessions.delete(id);
    void entry.transport
      .close()
      .catch(() => {})
      .finally(() => answerOrphanedPosts(entry));
  }

  /** Close every session idle beyond the timeout. Returns the closed IDs. */
  sweep(): string[] {
    const deadline = this.now() - this.idleTimeoutMs;
    const expired: string[] = [];

    for (const [id, entry] of this.sessions) {
      if (!this.isBusy(entry) && entry.lastActivity < deadline) expired.push(id);
    }
    for (const id of expired) this.close(id);

    return expired;
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id);
    this.stopSweeper();
  }

  startSweeper(intervalMs: number = SESSION_SWEEP_INTERVAL_MS): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      for (const id of this.sweep()) {
        console.error(`Session ${id} expired after ${this.idleTimeoutMs}ms idle`);
      }
    }, intervalMs);
    // Do not hold the event loop open on this timer.
    this.sweeper.unref?.();
  }

  stopSweeper(): void {
    if (!this.sweeper) return;
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
}

/**
 * Validate a configured MCP path and strip any trailing slash, so "/plex/" and
 * "/plex" serve the same endpoint. Throws on anything that is not a plain path.
 * Non-ASCII is refused because request paths arrive percent-encoded, so a
 * configured "/plëx" could never match.
 */
export function normalizeMcpPath(raw: string): string {
  if (!raw.startsWith("/") || /[?#]|[^\x21-\x7e]/.test(raw)) {
    throw new Error(
      `Invalid MCP path: "${raw}". It must start with "/" and contain only printable ASCII, with no query, fragment or whitespace.`
    );
  }
  const path = stripTrailingSlashes(raw);
  if (path === HEALTH_PATH) {
    throw new Error(`Invalid MCP path: "${raw}" is reserved for the health check.`);
  }
  return path;
}

function stripTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

function sendJson(res: Pick<ServerResponse, "writeHead" | "end">, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendRpcError(res: Pick<ServerResponse, "writeHead" | "end">, status: number, code: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

/** A rejected SDK send cannot complete its JSON response. Release that POST. */
function endFailedReply(res: TrackedResponse): void {
  if (!res.destroyed && !res.headersSent && !res.writableEnded) {
    sendRpcError(res, 500, -32603, "Failed to send response");
  }
}

export interface McpHandlerOptions {
  /** Called once per new session to build a dedicated Server instance. */
  getServer: () => Server;
  serverName: string;
  store: SessionStore;
  maxBodyBytes?: number;
  /** Path the MCP endpoint is served on. Defaults to DEFAULT_MCP_PATH. */
  mcpPath?: string;
}

/**
 * Build the node:http request handler for HTTP transport mode.
 *
 * Exposed separately from startServer so it can be exercised against an
 * ephemeral port without going through argv parsing.
 */
export function createMcpRequestHandler(options: McpHandlerOptions) {
  const { getServer, serverName, store } = options;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const mcpPath = normalizeMcpPath(options.mcpPath ?? DEFAULT_MCP_PATH);

  // SDK onmessage runs inside handleRequest, after HTTP validation and stream registration.
  // Keep the originating POST even when several handlers share one session.
  const currentPost = new AsyncLocalStorage<OpenPost | undefined>();

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (url.pathname === HEALTH_PATH && req.method === "GET") {
      sendJson(res, 200, { status: "ok", server: serverName, sessions: store.size });
      return;
    }

    // Reverse proxies often forward the prefix with a trailing slash.
    if (stripTrailingSlashes(url.pathname) !== mcpPath) {
      sendJson(res, 404, {
        error: "Not Found",
        message: `Use POST ${mcpPath} for MCP requests, or GET ${HEALTH_PATH} for health check`,
      });
      return;
    }

    const rawSessionId = req.headers["mcp-session-id"];
    const sessionId = typeof rawSessionId === "string" ? rawSessionId : undefined;

    // Not GET: its SSE stream stays open as long as the client likes, and would keep an
    // otherwise idle session alive for good.
    const post = req.method === "POST" && sessionId ? store.trackRequest(sessionId, res) : undefined;

    // GET (SSE stream) and DELETE (session teardown) carry no body and always
    // belong to an existing session.
    if (req.method !== "POST") {
      if (!sessionId) {
        sendRpcError(res, 400, -32000, "Missing mcp-session-id header");
        return;
      }
      const transport = store.get(sessionId);
      if (!transport) {
        sendRpcError(res, 404, -32001, "Session not found or expired");
        return;
      }
      await (transport as StreamableHTTPServerTransport).handleRequest(req, res);
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBody(req, maxBodyBytes);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        // Close the connection once the 413 is flushed — we are deliberately
        // not draining the rest of an oversized upload.
        res.setHeader("Connection", "close");
        res.once("finish", () => req.destroy());
        sendRpcError(res, 413, -32600, error.message);
        return;
      }
      sendRpcError(res, 400, -32600, "Failed to read request body");
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      sendRpcError(res, 400, -32700, "Parse error");
      return;
    }

    // ── Existing session ──────────────────────────────────────────────────
    if (sessionId) {
      const transport = store.get(sessionId);
      if (!transport) {
        sendRpcError(res, 404, -32001, "Session not found or expired");
        return;
      }
      if (res.destroyed) return;
      await currentPost.run(post, () => (transport as StreamableHTTPServerTransport).handleRequest(req, res, body));
      return;
    }

    // ── New session ───────────────────────────────────────────────────────
    if (store.isFull()) {
      sendRpcError(res, 503, -32000, "Server at session capacity, try again later");
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
    });

    transport.onclose = () => {
      if (transport.sessionId) store.close(transport.sessionId);
    };

    // The SDK has no reply hook. Patch send() so the store knows which requests already have a
    // reply: a response closes only when its whole batch is answered, too late to stop a cancel
    // arriving meanwhile from being answered a second time.
    const send = transport.send.bind(transport);
    transport.send = async (message, sendOptions) => {
      const isReply = isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message);
      // Mark the handoff before an await can let close() replace the completed reply.
      const post = transport.sessionId && isReply && message.id !== undefined
        ? store.recordReply(transport.sessionId, message.id)
        : undefined;
      try {
        await send(message, sendOptions);
      } catch (error) {
        if (post) endFailedReply(post.res);
        throw error;
      }
    };

    // A dedicated Server per session — the whole point of the session map.
    await getServer().connect(transport);
    const receive = transport.onmessage!;
    transport.onmessage = (message, extra) => {
      const post = currentPost.getStore();
      const id = transport.sessionId;
      const request = isJSONRPCRequest(message);
      if (post && id && request) store.recordMessage(id, post, message);
      receive(message, extra);
      if (post && id && !request) {
        // All requests in a batch are registered before cancellation takes effect,
        // including a request following its cancellation in the same batch.
        queueMicrotask(() => store.recordMessage(id, post, message));
      }
    };
    await transport.handleRequest(req, res, body);

    // sessionId is only assigned once the initialize request has been handled.
    if (transport.sessionId) {
      try {
        store.add(transport);
        console.error(`Session ${transport.sessionId} initialized (total: ${store.size})`);
      } catch (error) {
        if (error instanceof SessionLimitError) {
          // onclose stays attached so the Server hears about it; the store never
          // held this session, so its close(id) is a no-op.
          void transport.close().catch(() => {});
          return;
        }
        throw error;
      }
    }
  };
}

/**
 * The address the HTTP transport listens on unless told otherwise.
 *
 * Loopback only: the endpoint has no authentication, so reaching it from
 * another machine must be something the operator asks for (`--host` or
 * `MCP_HOST`), never the default.
 */
export const DEFAULT_MCP_HOST = "127.0.0.1";

/** True for addresses only this machine can reach. */
export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  return (
    value === "localhost" || value === "::1" || /^(::ffff:)?127(\.\d{1,3}){3}$/.test(value)
  );
}

/** Host and port as they appear in a URL: IPv6 addresses need brackets. */
export function formatHostPort(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

export function parseArgs(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): { transport: TransportMode; port: number; mcpPath: string; host: string } {
  let transport: TransportMode = "stdio";
  let port = 3000;
  let mcpPath = DEFAULT_MCP_PATH;
  let host = DEFAULT_MCP_HOST;
  let hostFromFlag = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--transport" && args[i + 1]) {
      const value = args[i + 1];
      if (value !== "stdio" && value !== "http") {
        throw new Error(`Invalid transport: ${value}. Must be "stdio" or "http".`);
      }
      transport = value;
      i++;
    }
    if (args[i] === "--port" && args[i + 1]) {
      port = parseInt(args[i + 1], 10);
      if (!Number.isFinite(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: ${args[i + 1]}`);
      }
      i++;
    }
    if (args[i] === "--path" && args[i + 1]) {
      mcpPath = normalizeMcpPath(args[i + 1]);
      i++;
    }
    if (args[i] === "--host" && args[i + 1]) {
      const value = args[i + 1].trim();
      // No address starts with a dash: this is the next flag, and taking it as
      // the host would also swallow that flag (`--host --transport http`).
      if (value.startsWith("-")) {
        throw new Error(`Invalid host: ${value}`);
      }
      if (value) {
        host = value;
        hostFromFlag = true;
      }
      i++;
    }
  }

  if (env.MCP_PORT) {
    const envPort = parseInt(env.MCP_PORT, 10);
    if (Number.isFinite(envPort) && envPort >= 1 && envPort <= 65535) {
      port = envPort;
    }
  }

  if (env.MCP_PATH) {
    mcpPath = normalizeMcpPath(env.MCP_PATH);
  }

  // Unlike MCP_PORT, MCP_HOST does not override the flag. The Docker image sets
  // MCP_HOST=0.0.0.0, and an explicit `--host 127.0.0.1` must not be widened by
  // a default the operator never typed. A blank value is ignored, so it cannot
  // fall through to Node's default of every interface.
  const envHost = env.MCP_HOST?.trim();
  if (envHost && !hostFromFlag) {
    host = envHost;
  }

  return { transport, port, mcpPath, host };
}

/**
 * Start the server on the transport selected by argv. Returns the HTTP server
 * when the transport is HTTP, and undefined over stdio.
 *
 * Takes a factory rather than an instance: HTTP mode needs a fresh Server per
 * session, and only the caller knows how to build one. The factory is told
 * which transport is active, since some tools behave differently over HTTP.
 */
export async function startServer(
  buildServer: (transport: TransportMode) => Server,
  serverName: string
): Promise<HttpServer | undefined> {
  const { transport, port, mcpPath, host } = parseArgs();
  const getServer = () => buildServer(transport);

  if (transport === "stdio") {
    // One process, one client, one session — no session tracking needed.
    await getServer().connect(new StdioServerTransport());
    console.error(`${serverName} running on stdio`);
    return undefined;
  }

  const store = new SessionStore({
    maxSessions: positiveIntFromEnv("MCP_MAX_SESSIONS", DEFAULT_MAX_SESSIONS),
    idleTimeoutMs:
      positiveIntFromEnv("SESSION_TIMEOUT_SECONDS", DEFAULT_SESSION_IDLE_MS / 1000) * 1000,
  });
  store.startSweeper();

  const httpServer = createServer(createMcpRequestHandler({ getServer, serverName, store, mcpPath }));

  const shutdown = () => {
    store.closeAll();
    httpServer.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  // Resolves once the socket is bound, so the log line can report the address
  // the socket really has. A bind failure rejects instead of surfacing as an
  // unhandled 'error' event.
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  // Report what was bound, not what was asked for: a name such as "localhost"
  // can resolve to either 127.0.0.1 or ::1.
  const bound = httpServer.address();
  const boundHost = bound && typeof bound === "object" ? bound.address : host;
  console.error(`${serverName} running on http://${formatHostPort(boundHost, port)}${mcpPath}`);
  if (!isLoopbackHost(boundHost)) {
    console.error(
      `Warning: listening on ${boundHost}, which other machines may be able to reach. ` +
        "This endpoint has no authentication: anyone who can connect can call every tool " +
        "with your configured credentials. Publish the port to trusted hosts only, or put " +
        "an authenticating proxy in front."
    );
  }
  return httpServer;
}
