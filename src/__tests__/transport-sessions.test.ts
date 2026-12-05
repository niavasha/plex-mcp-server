import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { IncomingMessage } from "node:http";

import {
  SessionStore,
  SessionLimitError,
  BodyTooLargeError,
  readBody,
  createMcpRequestHandler,
  normalizeMcpPath,
  DEFAULT_MAX_BODY_BYTES,
} from "../shared/transport.js";

// ── helpers ──────────────────────────────────────────────────────────────────

/** Minimal stand-in for a StreamableHTTPServerTransport. */
function fakeTransport(sessionId: string) {
  return {
    sessionId,
    send: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    onclose: undefined as (() => void) | undefined,
  };
}

/** A POST's response as the session store sees it: one nobody has answered yet. */
function fakeResponse() {
  return Object.assign(new EventEmitter(), {
    headersSent: false,
    writableEnded: false,
    writeHead: vi.fn(),
    end: vi.fn(),
  });
}

/** Turn a string into something shaped like an IncomingMessage. */
function fakeRequest(body: string): IncomingMessage {
  return Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
}

// ── readBody ─────────────────────────────────────────────────────────────────

describe("readBody", () => {
  it("reads a complete body", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 });
    await expect(readBody(fakeRequest(body), 1024)).resolves.toBe(body);
  });

  it("reads an empty body as an empty string", async () => {
    await expect(readBody(fakeRequest(""), 1024)).resolves.toBe("");
  });

  // Regression: the body was previously accumulated with no upper bound, so an
  // unauthenticated POST to /mcp could exhaust process memory.
  it("rejects a body larger than the limit", async () => {
    const huge = "x".repeat(5000);
    await expect(readBody(fakeRequest(huge), 1024)).rejects.toBeInstanceOf(
      BodyTooLargeError
    );
  });

  it("enforces the limit across chunks, not just per chunk", async () => {
    const req = Readable.from([
      Buffer.from("x".repeat(600)),
      Buffer.from("x".repeat(600)),
    ]) as unknown as IncomingMessage;

    await expect(readBody(req, 1024)).rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it("accepts a body exactly at the limit", async () => {
    const exact = "x".repeat(1024);
    await expect(readBody(fakeRequest(exact), 1024)).resolves.toHaveLength(1024);
  });
});

// ── SessionStore ─────────────────────────────────────────────────────────────

describe("SessionStore", () => {
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    clock = 1_000_000;
  });

  function makeStore(overrides: Partial<{ maxSessions: number; idleTimeoutMs: number }> = {}) {
    return new SessionStore({
      maxSessions: overrides.maxSessions ?? 4,
      idleTimeoutMs: overrides.idleTimeoutMs ?? 300_000,
      now,
    });
  }

  it("stores and retrieves a session by id", () => {
    const store = makeStore();
    const t = fakeTransport("abc");
    store.add(t as never);

    expect(store.size).toBe(1);
    expect(store.get("abc")).toBe(t);
  });

  it("returns undefined for an unknown session id", () => {
    expect(makeStore().get("nope")).toBeUndefined();
  });

  // Regression: every POST without a session header created a transport, a
  // server and a timer, with no ceiling.
  it("refuses to exceed maxSessions", () => {
    const store = makeStore({ maxSessions: 2 });
    store.add(fakeTransport("a") as never);
    store.add(fakeTransport("b") as never);

    expect(() => store.add(fakeTransport("c") as never)).toThrow(SessionLimitError);
    expect(store.size).toBe(2);
  });

  it("frees capacity when a session is closed", () => {
    const store = makeStore({ maxSessions: 1 });
    store.add(fakeTransport("a") as never);
    store.close("a");

    expect(store.size).toBe(0);
    expect(() => store.add(fakeTransport("b") as never)).not.toThrow();
  });

  it("sweeps sessions idle beyond the timeout", () => {
    const store = makeStore({ idleTimeoutMs: 300_000 });
    const t = fakeTransport("stale");
    store.add(t as never);

    clock += 300_001;
    const closed = store.sweep();

    expect(closed).toEqual(["stale"]);
    expect(store.size).toBe(0);
    expect(t.close).toHaveBeenCalled();
  });

  it("does not sweep a session that is still within the timeout", () => {
    const store = makeStore({ idleTimeoutMs: 300_000 });
    store.add(fakeTransport("fresh") as never);

    clock += 299_000;

    expect(store.sweep()).toEqual([]);
    expect(store.size).toBe(1);
  });

  // THE core regression from PR #89: activity was written to a dead field, so
  // the idle deadline never moved and every session died 300s after creation
  // no matter how busy it was.
  it("keeps an actively used session alive indefinitely", () => {
    const store = makeStore({ idleTimeoutMs: 300_000 });
    store.add(fakeTransport("busy") as never);

    // Simulate 20 minutes of traffic, one request every 4 minutes.
    for (let i = 0; i < 5; i++) {
      clock += 240_000;
      expect(store.get("busy")).toBeDefined();
      expect(store.sweep()).toEqual([]);
    }

    expect(store.size).toBe(1);
  });

  it("treats get() as activity", () => {
    const store = makeStore({ idleTimeoutMs: 300_000 });
    store.add(fakeTransport("x") as never);

    clock += 299_000;
    store.get("x"); // touch
    clock += 299_000;

    expect(store.sweep()).toEqual([]);
  });

  it("expires a session that goes quiet after being busy", () => {
    const store = makeStore({ idleTimeoutMs: 300_000 });
    store.add(fakeTransport("x") as never);

    clock += 100_000;
    store.get("x");
    clock += 300_001;

    expect(store.sweep()).toEqual(["x"]);
  });

  // #246 item 7: a request longer than the idle timeout lost its session midway.
  it("does not expire a session while one of its requests runs", () => {
    const store = makeStore({ idleTimeoutMs: 300_000 });
    store.add(fakeTransport("x") as never);
    const res = new EventEmitter();

    store.trackRequest("x", res as never);
    clock += 3_000_000;
    expect(store.sweep()).toEqual([]);

    res.emit("close");
    clock += 300_000;
    expect(store.sweep()).toEqual([]);
    clock += 1;
    expect(store.sweep()).toEqual(["x"]);
  });

  it("ignores a request for an unknown session", () => {
    const store = makeStore();
    expect(() => store.trackRequest("missing", new EventEmitter() as never)).not.toThrow();
  });

  describe("cancelled requests", () => {
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "slow" } });
    const cancel = (requestId: number) => ({ jsonrpc: "2.0" as const, method: "notifications/cancelled", params: { requestId } });

    /** Sends `body` to session x as one POST, which stays open until the returned emitter closes. */
    function send(store: SessionStore, body: unknown) {
      const res = fakeResponse();
      const post = store.trackRequest("x", res as never);
      for (const message of Array.isArray(body) ? body : [body]) {
        store.recordMessage("x", post, message as JSONRPCMessage);
      }
      return res;
    }

    // The server never answers a cancelled call, so its POST stayed open and the session never expired.
    it("expire a session whose only running request was cancelled, though its POST stays open", () => {
      const store = makeStore({ idleTimeoutMs: 300_000 });
      store.add(fakeTransport("x") as never);
      send(store, call(1));
      clock += 600_000;
      expect(store.sweep()).toEqual([]);

      send(store, cancel(1)).emit("close");
      clock += 300_000;
      expect(store.sweep()).toEqual([]);
      clock += 1;
      expect(store.sweep()).toEqual(["x"]);
    });

    it("keep a batch's session until its other request is answered", () => {
      const store = makeStore({ idleTimeoutMs: 300_000 });
      store.add(fakeTransport("x") as never);
      const batch = send(store, [call(1), call(2)]);
      send(store, cancel(1)).emit("close");
      clock += 600_000;
      expect(store.sweep()).toEqual([]);

      batch.emit("close");
      clock += 300_001;
      expect(store.sweep()).toEqual(["x"]);
    });

    it("do not stop another request from counting as running", () => {
      const store = makeStore({ idleTimeoutMs: 300_000 });
      store.add(fakeTransport("x") as never);
      send(store, call(1));
      send(store, cancel(2)).emit("close");
      clock += 600_000;
      expect(store.sweep()).toEqual([]);
    });

    it("are ignored for an unknown session", () => {
      const store = makeStore();
      expect(() => store.recordMessage("missing", undefined, cancel(1))).not.toThrow();
    });

    // A POST is answered only once every request in it has a reply, and a cancelled one never gets one.
    it("are answered with an error, so a batch holding one can finish", () => {
      const store = makeStore();
      const transport = fakeTransport("x");
      store.add(transport as never);
      send(store, [call(1), call(2)]);

      send(store, cancel(1));

      expect(transport.send).toHaveBeenCalledTimes(1);
      expect(transport.send).toHaveBeenCalledWith({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32800, message: "Request cancelled" },
      });
    });

    it("are answered once, however often they are cancelled", () => {
      const store = makeStore();
      const transport = fakeTransport("x");
      store.add(transport as never);
      send(store, call(1));
      send(store, cancel(1));
      send(store, cancel(1));
      expect(transport.send).toHaveBeenCalledTimes(1);
    });

    it("are not answered when the request already has its reply", () => {
      const store = makeStore();
      const transport = fakeTransport("x");
      store.add(transport as never);
      send(store, [call(1), call(2)]);
      store.recordReply("x", 1);
      send(store, cancel(1));
      expect(transport.send).not.toHaveBeenCalled();
    });

    it("are not answered when they name no request of the session", () => {
      const store = makeStore();
      const transport = fakeTransport("x");
      store.add(transport as never);
      send(store, call(1));
      send(store, cancel(2));
      expect(transport.send).not.toHaveBeenCalled();
    });

    it("are reported, with their session, when answering fails", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const store = makeStore();
        const transport = fakeTransport("x");
        transport.send.mockRejectedValue(new Error("closed"));
        store.add(transport as never);
        const response = send(store, call(1));
        send(store, cancel(1));
        await vi.waitFor(() =>
          expect(errors).toHaveBeenCalledWith(expect.stringContaining("%s"), "x", "1", expect.any(Error))
        );
        expect(response.writeHead).toHaveBeenCalledWith(500, expect.any(Object));
      } finally {
        errors.mockRestore();
      }
    });

    // The client chooses the id, so it must not be able to forge log lines.
    it("are reported without the line breaks of a client-chosen id", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const store = makeStore();
        const transport = fakeTransport("x");
        transport.send.mockRejectedValue(new Error("closed"));
        store.add(transport as never);
        const id = "a\r\nSession y expired %s";
        send(store, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "slow" } });
        send(store, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
        await vi.waitFor(() =>
          expect(errors).toHaveBeenCalledWith(expect.not.stringMatching(/[\r\n]/), "x", "a  Session y expired %s", expect.any(Error))
        );
      } finally {
        errors.mockRestore();
      }
    });
  });

  describe("replies", () => {
    it("count as activity", () => {
      const store = makeStore({ idleTimeoutMs: 300_000 });
      store.add(fakeTransport("x") as never);
      store.recordMessage("x", store.trackRequest("x", fakeResponse() as never), { jsonrpc: "2.0", id: 1, method: "tools/call" });
      clock += 600_000;
      store.recordReply("x", 1);
      clock += 300_000;
      expect(store.sweep()).toEqual([]);
    });

    it("do not count as activity when no POST awaits the request", () => {
      const store = makeStore({ idleTimeoutMs: 300_000 });
      store.add(fakeTransport("x") as never);
      clock += 200_000;
      store.recordReply("x", 1);
      clock += 200_000;
      expect(store.sweep()).toEqual(["x"]);
    });

    it("are ignored for an unknown session", () => {
      const store = makeStore();
      expect(() => store.recordReply("missing", 1)).not.toThrow();
    });
  });

  // The SDK's close() never answers a POST still waiting, so it stayed open until the client left.
  describe("closing a session answers its POSTs the SDK left open", () => {
    const call = { jsonrpc: "2.0" as const, id: 1, method: "tools/call", params: { name: "slow" } };

    it("with a 404, like any request to a closed session", async () => {
      const store = makeStore();
      store.add(fakeTransport("x") as never);
      const res = fakeResponse();
      store.recordMessage("x", store.trackRequest("x", res as never), call);

      store.close("x");

      await vi.waitFor(() => expect(res.writeHead).toHaveBeenCalledWith(404, expect.any(Object)));
      expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ error: { code: -32001 } });
    });

    it("but not one still being read, which the handler answers itself, nor one already answered", async () => {
      const store = makeStore();
      store.add(fakeTransport("x") as never);
      const reading = fakeResponse();
      store.trackRequest("x", reading as never);
      const answered = Object.assign(fakeResponse(), { headersSent: true });
      store.recordMessage("x", store.trackRequest("x", answered as never), call);

      store.close("x");
      await new Promise((resolve) => setImmediate(resolve));

      expect(reading.writeHead).not.toHaveBeenCalled();
      expect(answered.writeHead).not.toHaveBeenCalled();
      expect(answered.end).not.toHaveBeenCalled();
    });
  });

  it("does not count a POST of only notifications as a running request", () => {
    const store = makeStore({ idleTimeoutMs: 300_000 });
    store.add(fakeTransport("x") as never);
    const res = fakeResponse();
    store.recordMessage("x", store.trackRequest("x", res as never), { jsonrpc: "2.0", method: "notifications/initialized" });
    clock += 300_001;
    expect(store.sweep()).toEqual(["x"]);
  });

  it("sweeps only the stale sessions, leaving fresh ones", () => {
    const store = makeStore({ idleTimeoutMs: 300_000 });
    store.add(fakeTransport("old") as never);
    clock += 200_000;
    store.add(fakeTransport("new") as never);
    clock += 150_000; // old: 350s idle, new: 150s idle

    expect(store.sweep()).toEqual(["old"]);
    expect(store.has("new")).toBe(true);
  });

  // The transport's onclose is the only route to the Server's own onclose, where
  // per-session cleanup hangs. It used to be detached here, so a session closed by
  // the sweeper or at shutdown never ran that cleanup.
  it("closing a session runs the transport's onclose once, without recursing", () => {
    const store = makeStore();
    const t = fakeTransport("a");
    // Like the real transport, close() fires onclose.
    t.close.mockImplementation(async () => t.onclose?.());
    let oncloseCalls = 0;
    store.add(t as never);
    t.onclose = () => {
      oncloseCalls++;
      store.close("a");
    };

    store.close("a");

    expect(oncloseCalls).toBe(1);
    expect(t.close).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });

  it("closing an unknown session is a no-op", () => {
    const store = makeStore();
    expect(() => store.close("ghost")).not.toThrow();
  });

  it("closeAll closes every session and empties the store", () => {
    const store = makeStore();
    const a = fakeTransport("a");
    const b = fakeTransport("b");
    store.add(a as never);
    store.add(b as never);

    store.closeAll();

    expect(store.size).toBe(0);
    expect(a.close).toHaveBeenCalled();
    expect(b.close).toHaveBeenCalled();
  });
});

// ── HTTP handler integration ─────────────────────────────────────────────────

/** Build a trivial but real MCP server exposing one tool. */
function buildTestServer() {
  const server = new Server(
    { name: "test-server", version: "0.0.0" },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: "ping", description: "ping", inputSchema: { type: "object" as const, properties: {} } },
    ],
  }));
  return server;
}

describe("MCP HTTP handler", () => {
  let httpServer: HttpServer;
  let baseUrl: string;
  let store: SessionStore;
  let serversCreated: number;

  beforeEach(async () => {
    serversCreated = 0;
    store = new SessionStore({ maxSessions: 4, idleTimeoutMs: 300_000 });

    const handler = createMcpRequestHandler({
      getServer: () => {
        serversCreated++;
        return buildTestServer();
      },
      serverName: "test-server",
      store,
      // Small cap so the oversize test stays fast and deterministic; the
      // production default is asserted separately below.
      maxBodyBytes: 2048,
    });

    httpServer = createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    store.closeAll();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("serves a health check", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ status: "ok" });
  });

  it("404s an unknown path", async () => {
    const res = await fetch(`${baseUrl}/nope`);
    expect(res.status).toBe(404);
  });

  it("rejects a body over the size cap with 413", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(8192),
    });
    expect(res.status).toBe(413);
  });

  it("ships a sane production body cap", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBeGreaterThan(64 * 1024);
    expect(DEFAULT_MAX_BODY_BYTES).toBeLessThanOrEqual(16 * 1024 * 1024);
  });

  it("returns a JSON-RPC parse error for malformed JSON", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: -32700 },
    });
  });

  it("404s a request carrying an unknown session id", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": "does-not-exist",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    });
    expect(res.status).toBe(404);
  });

  // THE bug PR #89 set out to fix: a single shared McpServer cannot back two
  // transports, so the second client used to get "400 already initialized".
  it("supports two concurrent clients, each with its own session", async () => {
    const clientA = new Client({ name: "a", version: "1.0" }, { capabilities: {} });
    const clientB = new Client({ name: "b", version: "1.0" }, { capabilities: {} });

    await clientA.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
    await clientB.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));

    const [a, b] = await Promise.all([clientA.listTools(), clientB.listTools()]);

    expect(a.tools[0].name).toBe("ping");
    expect(b.tools[0].name).toBe("ping");
    expect(store.size).toBe(2);
    expect(serversCreated).toBe(2);

    await clientA.close();
    await clientB.close();
  });

  it("reuses one session across sequential requests from the same client", async () => {
    const client = new Client({ name: "a", version: "1.0" }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));

    await client.listTools();
    await client.listTools();
    await client.listTools();

    expect(store.size).toBe(1);
    expect(serversCreated).toBe(1);

    await client.close();
  });

  it("rejects a new session with 503 once the session cap is reached", async () => {
    const clients: Client[] = [];
    for (let i = 0; i < 4; i++) {
      const c = new Client({ name: `c${i}`, version: "1.0" }, { capabilities: {} });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
      clients.push(c);
    }
    expect(store.size).toBe(4);

    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "initialize",
        id: 1,
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "overflow", version: "1.0" },
        },
      }),
    });

    expect(res.status).toBe(503);

    for (const c of clients) await c.close();
  });
});

// Per-session cleanup (the export store's temp directory, for one) hangs off the
// Server's onclose. Every way a session ends has to reach it, not only DELETE.
describe("a session's Server is told when the session ends", () => {
  let httpServer: HttpServer;
  let baseUrl: string;
  let clock: number;
  let serverClosed: ReturnType<typeof vi.fn<() => void>>;

  const initializeRequest = () =>
    fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "initialize",
        id: 1,
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1.0" } },
      }),
    });

  async function listen(store: SessionStore) {
    const handler = createMcpRequestHandler({
      getServer: () => {
        const server = buildTestServer();
        server.onclose = () => serverClosed();
        return server;
      },
      serverName: "test-server",
      store,
    });
    httpServer = createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  }

  beforeEach(() => {
    clock = 1_000_000;
    serverClosed = vi.fn<() => void>();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("not while the session is live (control)", async () => {
    const store = new SessionStore({ idleTimeoutMs: 300_000, now: () => clock });
    await listen(store);
    expect((await initializeRequest()).status).toBe(200);

    clock += 299_000;
    expect(store.sweep()).toEqual([]);

    expect(serverClosed).not.toHaveBeenCalled();
    store.closeAll();
  });

  it("when the idle sweeper expires it", async () => {
    const store = new SessionStore({ idleTimeoutMs: 300_000, now: () => clock });
    await listen(store);
    expect((await initializeRequest()).status).toBe(200);

    clock += 300_001;
    expect(store.sweep()).toHaveLength(1);

    await vi.waitFor(() => expect(serverClosed).toHaveBeenCalledTimes(1));
    expect(store.size).toBe(0);
  });

  it("when every session is closed at shutdown", async () => {
    const store = new SessionStore({ idleTimeoutMs: 300_000, now: () => clock });
    await listen(store);
    expect((await initializeRequest()).status).toBe(200);

    store.closeAll();

    await vi.waitFor(() => expect(serverClosed).toHaveBeenCalledTimes(1));
  });

  it("when the session cannot be registered because the store filled up meanwhile", async () => {
    // isFull() is checked before the Server is built; add() can still lose the race.
    class RacingStore extends SessionStore {
      override add(): void {
        throw new SessionLimitError(0);
      }
    }
    await listen(new RacingStore());

    await initializeRequest();

    await vi.waitFor(() => expect(serverClosed).toHaveBeenCalledTimes(1));
  });
});

describe("a request that outlasts the idle timeout over the real HTTP handler", () => {
  let httpServer: HttpServer;
  let baseUrl: string;
  let clock: number;
  let store: SessionStore;
  let entered: () => void;
  let signals: Map<string | number, AbortSignal>;
  let waiting: (() => void)[];
  // Frees every call waiting, a batch's included.
  const release = () => waiting.splice(0).forEach((resolve) => resolve());

  const post = (
    body: unknown,
    sessionId?: string,
    options?: { signal?: AbortSignal; headers?: Record<string, string> }
  ) =>
    fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...options?.headers,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
      signal: options?.signal,
    });

  beforeEach(async () => {
    clock = 1_000_000;
    waiting = [];
    signals = new Map();
    entered = () => {};
    store = new SessionStore({ idleTimeoutMs: 300_000, now: () => clock });
    const handler = createMcpRequestHandler({
      getServer: () => {
        const server = buildTestServer();
        // tools/list waits until the test lets it finish.
        server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
          signals.set(extra.requestId, extra.signal);
          entered();
          await new Promise<void>((resolve) => waiting.push(resolve));
          return { tools: [] };
        });
        return server;
      },
      serverName: "test-server",
      store,
    });
    httpServer = createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    release();
    store.closeAll();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  async function initialize(): Promise<string> {
    const init = await post({
      jsonrpc: "2.0",
      method: "initialize",
      id: 1,
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1.0" } },
    });
    expect(init.status).toBe(200);
    return init.headers.get("mcp-session-id")!;
  }

  it("keeps its session until it ends, then counts idle time from its end", async () => {
    const sessionId = await initialize();
    const handlerEntered = new Promise<void>((resolve) => (entered = resolve));

    const slow = post({ jsonrpc: "2.0", method: "tools/list", id: 2 }, sessionId);
    await handlerEntered;
    clock += 600_000;
    expect(store.sweep()).toEqual([]);

    release();
    expect((await slow).status).toBe(200);
    expect(store.sweep()).toEqual([]);
    clock += 300_001;
    expect(store.sweep()).toEqual([sessionId]);
  });

  it("stops keeping its session once the client cancels it", async () => {
    const sessionId = await initialize();
    const handlerEntered = new Promise<void>((resolve) => (entered = resolve));

    const slow = post({ jsonrpc: "2.0", method: "tools/list", id: 2 }, sessionId);
    await handlerEntered;
    const cancelled = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } }, sessionId);
    expect(cancelled.status).toBe(202);
    // The SDK never answers a cancelled request, so the server answers it, and the POST ends at once.
    const answered = await slow;
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ id: 2, error: { code: -32800 } });
    release();

    clock += 300_001;
    expect(store.sweep()).toEqual([sessionId]);
  });

  // The SDK answers a batch only once every request in it has a reply, and a cancelled one never gets one.
  it("answers a batch's other requests when one was cancelled, and lets the session expire", async () => {
    const sessionId = await initialize();
    let entries = 0;
    const bothEntered = new Promise<void>((resolve) => {
      entered = () => {
        if (++entries === 2) resolve();
      };
    });

    const batch = post(
      [
        { jsonrpc: "2.0", method: "tools/list", id: 2 },
        { jsonrpc: "2.0", method: "tools/list", id: 3 },
      ],
      sessionId
    );
    await bothEntered;
    const cancelled = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } }, sessionId);
    expect(cancelled.status).toBe(202);
    release();

    const answered = await batch;
    expect(answered.status).toBe(200);
    const replies = (await answered.json()) as { id: number; result?: unknown; error?: unknown }[];
    expect(replies.find((reply) => reply.id === 3)).toMatchObject({ result: { tools: [] } });

    clock += 300_001;
    expect(store.sweep()).toEqual([sessionId]);
  });

  it.each(["first", "last"])("finishes a batch with its cancellation %s", async (order) => {
    const sessionId = await initialize();
    const calls = [
      { jsonrpc: "2.0", method: "tools/list", id: 2 },
      { jsonrpc: "2.0", method: "ping", id: 3 },
    ];
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } };
    const batch = order === "first" ? [cancel, ...calls] : [...calls, cancel];
    const response = await post(batch, sessionId, { signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { jsonrpc: "2.0", id: 2, error: { code: -32800, message: "Request cancelled" } },
      { jsonrpc: "2.0", id: 3, result: {} },
    ]);
  });

  it("leaves a running request alone when the SDK rejects the cancellation POST", async () => {
    const sessionId = await initialize();
    const pending = post({ jsonrpc: "2.0", method: "tools/list", id: 2 }, sessionId);
    await vi.waitFor(() => expect(signals.has(2)).toBe(true));
    const rejected = await post(
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } },
      sessionId,
      { headers: { "Content-Type": "text/plain" } }
    );
    expect(rejected.status).toBe(415);
    expect(signals.get(2)?.aborted).toBe(false);
    release();
    expect(await (await pending).json()).toMatchObject({ id: 2, result: { tools: [] } });
  });

  it("aborts every unfinished call on a dropped POST and serves the session's other POSTs", async () => {
    const sessionId = await initialize();
    const caller = new AbortController();
    const call = (id: number) => ({ jsonrpc: "2.0", method: "tools/list", id });
    const abandoned = post([call(2), call(3)], sessionId, { signal: caller.signal });
    const other = post(call(4), sessionId);
    await vi.waitFor(() => expect(signals.size).toBe(3));
    caller.abort();
    await expect(abandoned).rejects.toThrow();
    await vi.waitFor(() => {
      expect(signals.get(2)?.aborted).toBe(true);
      expect(signals.get(3)?.aborted).toBe(true);
    });
    expect(signals.get(4)?.aborted).toBe(false);
    release();
    expect(await (await other).json()).toMatchObject({ id: 4, result: { tools: [] } });
    expect((await post({ jsonrpc: "2.0", method: "ping", id: 5 }, sessionId)).status).toBe(200);
  });

  it("terminates an unfinished POST when the client deletes its session", async () => {
    const sessionId = await initialize();
    const pending = post({ jsonrpc: "2.0", method: "tools/list", id: 2 }, sessionId);
    await vi.waitFor(() => expect(signals.has(2)).toBe(true));
    const deleted = await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: { "mcp-session-id": sessionId } });
    expect(deleted.status).toBe(200);
    expect((await pending).status).toBe(404);
    expect(signals.get(2)?.aborted).toBe(true);
  });

  it.each(["close", "closeAll"] as const)("flushes an SDK result when %s runs before the HTTP write", async (close) => {
    const sessionId = await initialize();
    const transport = store.get(sessionId)!;
    const send = transport.send.bind(transport);
    transport.send = (message) => {
      const sent = send(message);
      // The SDK now owns the response, but Node has not written its headers yet.
      if (close === "close") store.close(sessionId);
      else store.closeAll();
      return sent;
    };
    const response = await post({ jsonrpc: "2.0", method: "ping", id: 2 }, sessionId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 2, result: {} });
    expect(store.has(sessionId)).toBe(false);
  });

});

describe("normalizeMcpPath", () => {
  it("keeps a plain path", () => {
    expect(normalizeMcpPath("/mcp")).toBe("/mcp");
    expect(normalizeMcpPath("/plex/mcp")).toBe("/plex/mcp");
  });

  it("strips trailing slashes but keeps the root", () => {
    expect(normalizeMcpPath("/plex/")).toBe("/plex");
    expect(normalizeMcpPath("/")).toBe("/");
  });

  // A non-ASCII path can never match: request paths arrive percent-encoded.
  it.each(["mcp", "", "/mcp?x=1", "/mcp#a", "/my mcp", "/plëx", "/mcp\u0000"])("rejects %j", (raw) => {
    expect(() => normalizeMcpPath(raw)).toThrow(/Invalid MCP path/);
  });

  it("refuses to shadow the health check", () => {
    expect(() => normalizeMcpPath("/health/")).toThrow(/health check/);
  });
});

describe("MCP HTTP handler with a custom path", () => {
  let httpServer: HttpServer;
  let baseUrl: string;
  let store: SessionStore;

  beforeEach(async () => {
    store = new SessionStore();
    const handler = createMcpRequestHandler({
      getServer: buildTestServer,
      serverName: "test-server",
      store,
      mcpPath: "/plex/mcp/",
    });
    httpServer = createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    store.closeAll();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("serves MCP on the configured path", async () => {
    const client = new Client({ name: "a", version: "1.0" }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/plex/mcp`)));

    const { tools } = await client.listTools();
    expect(tools[0].name).toBe("ping");

    await client.close();
  });

  it("no longer answers on the default path", async () => {
    const res = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({
      message: expect.stringContaining("POST /plex/mcp"),
    });
  });

  it("keeps the health check at /health", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
  });

  // Reverse proxies often forward the prefix with a trailing slash.
  it("serves MCP when the request adds a trailing slash", async () => {
    const client = new Client({ name: "a", version: "1.0" }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/plex/mcp/`)));

    const { tools } = await client.listTools();
    expect(tools[0].name).toBe("ping");

    await client.close();
  });

  it.each(["/plex/mcpx", "/plex/mcp/x", "/plex", "/plex/mcp//x"])("still 404s %s", async (path) => {
    const res = await fetch(`${baseUrl}${path}`, { method: "POST", body: "{}" });
    expect(res.status).toBe(404);
  });
});
