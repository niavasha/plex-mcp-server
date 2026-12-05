import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionStore, createMcpRequestHandler } from "../shared/transport.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError, ResourceListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  EXPORT_PART_STALE_MS,
  ExportStore,
  exportHeartbeatIntervalMs,
  registerExportResources,
  startExportHeartbeat,
  sweepExpiredExports,
} from "../plex/export-store.js";
import { protocolVersionOf, toWireResponse } from "../plex/tool-registry.js";
import { PlexTools } from "../plex/tools.js";
import type { PlexClient } from "../plex/client.js";

/** reserve() returns the ".part" path an export is written to. publish() renames it to this. */
const publishedPath = (reservedPath: string) => reservedPath.replace(/\.part$/, "");

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false
  );

// Every store in this file gets its own root. The default root is only removed by a
// process exit handler, which never runs in a test worker, so using it would leave a
// directory behind on every run.
let fileRoot: string;

beforeAll(async () => {
  fileRoot = await mkdtemp(path.join(tmpdir(), "export-store-file-"));
});

afterAll(async () => {
  await rm(fileRoot, { recursive: true, force: true });
});

function createMockClient() {
  return {
    makeRequest: vi.fn(),
    getPlexTypeId: vi.fn((type: string) => (type === "movie" ? 1 : 2)),
  };
}

describe("ExportStore", () => {
  let store: ExportStore;

  beforeEach(() => {
    store = new ExportStore({ root: fileRoot });
  });

  afterEach(async () => {
    await store.dispose();
  });

  it("serves a published file by URI and lists it", async () => {
    await writeFile(await store.reserve("a.json"), "[1]\n");
    const file = await store.publish("a.json");

    expect(file).toMatchObject({ uri: "plex-export:///a.json", name: "a.json", mimeType: "application/json", size: 4 });
    expect(store.list()).toEqual([file]);
    expect(await store.read(file.uri)).toBe("[1]\n");
  });

  // #246 item 1: a session that exported repeatedly grew by one full export each time.
  it("removes the session's oldest exports once a new one does not fit", async () => {
    const small = new ExportStore({ root: fileRoot, maxBytes: 10 });
    try {
      const published = [];
      for (const name of ["a.json", "b.json", "c.json"]) {
        await writeFile(await small.reserve(name), "[12]");
        published.push(await small.publish(name));
      }
      const [oldest, ...kept] = published;

      expect(small.list()).toEqual(kept);
      await expect(small.read(oldest.uri)).rejects.toThrow(/Unknown resource/);
      expect((await readdir(path.dirname(await small.reserve("x.json")))).sort()).toEqual(["b.json", "c.json", "x.json.part"]);
    } finally {
      await small.dispose();
    }
  });

  it("refuses an export that alone is larger than the session may keep, and keeps the others", async () => {
    const small = new ExportStore({ root: fileRoot, maxBytes: 10 });
    try {
      await writeFile(await small.reserve("a.json"), "[1]");
      const kept = await small.publish("a.json");
      await writeFile(await small.reserve("big.json"), "[1234567890]");

      await expect(small.publish("big.json")).rejects.toThrow(/larger than the 10 bytes a session may keep/);
      await expect(small.publish("big.json")).rejects.toMatchObject({ code: ErrorCode.InvalidRequest });
      expect(small.list()).toEqual([kept]);
    } finally {
      await small.dispose();
    }
  });

  it("evicts the oldest published file when tiny exports reach the configured count", async () => {
    vi.stubEnv("PLEX_EXPORT_MAX_FILES", "2");
    const limited = new ExportStore({ root: fileRoot });
    try {
      const first = await limited.reserve("first.json");
      await writeFile(first, "[]");
      await limited.publish("first.json");
      for (const name of ["second.json", "third.json"]) {
        await writeFile(await limited.reserve(name), "[]");
        await limited.publish(name);
      }
      expect(limited.list().map((file) => file.name)).toEqual(["second.json", "third.json"]);
      expect((await readdir(path.dirname(first))).sort()).toEqual(["second.json", "third.json"]);
      await expect(limited.read("plex-export:///first.json")).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    } finally {
      vi.unstubAllEnvs();
      await limited.dispose();
    }
  });

  it("takes the limit from PLEX_EXPORT_MAX_BYTES, 256 KiB by default", () => {
    const saved = process.env.PLEX_EXPORT_MAX_BYTES;
    try {
      delete process.env.PLEX_EXPORT_MAX_BYTES;
      expect(new ExportStore().maxBytes).toBe(262_144);
      process.env.PLEX_EXPORT_MAX_BYTES = "1000";
      expect(new ExportStore().maxBytes).toBe(1000);
    } finally {
      if (saved === undefined) delete process.env.PLEX_EXPORT_MAX_BYTES;
      else process.env.PLEX_EXPORT_MAX_BYTES = saved;
    }
  });

  it("does not expose a reserved file until it is published", async () => {
    await writeFile(await store.reserve("a.json"), "[]");

    expect(store.list()).toEqual([]);
    await expect(store.read("plex-export:///a.json")).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  it("says a published file deleted from outside is unknown, without the server's path", async () => {
    const filePath = await store.reserve("a.json");
    await writeFile(filePath, "[]");
    const file = await store.publish("a.json");
    await rm(publishedPath(filePath));

    const error = await store.read(file.uri).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(ErrorCode.InvalidParams);
    expect((error as McpError).message).not.toContain(path.dirname(filePath));
    expect(store.list()).toEqual([]);
  });

  it("reports any other read failure without the server's path", async () => {
    const filePath = await store.reserve("a.json");
    await writeFile(filePath, "[]");
    const file = await store.publish("a.json");
    // Reading a directory fails with EISDIR, whose message names the path.
    await rm(publishedPath(filePath));
    await mkdir(publishedPath(filePath));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const error = await store.read(file.uri).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).code).toBe(ErrorCode.InternalError);
      expect((error as McpError).message).not.toContain(path.dirname(filePath));
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("refuses URIs it did not publish, including path traversal", async () => {
    await expect(store.read("plex-export:///../../etc/passwd")).rejects.toBeInstanceOf(McpError);
    await expect(store.read("file:///etc/passwd")).rejects.toBeInstanceOf(McpError);
  });

  it("uses one directory for concurrent reservations and removes it on dispose", async () => {
    const [a, b] = await Promise.all([store.reserve("a.json"), store.reserve("b.json")]);
    expect(path.dirname(a)).toBe(path.dirname(b));
    await mkdir(path.dirname(a), { recursive: true });
    await store.dispose();
    expect(await exists(path.dirname(a))).toBe(false);
  });

  it("dispose is safe when nothing was ever reserved", async () => {
    await expect(new ExportStore().dispose()).resolves.toBeUndefined();
  });
});

describe("ExportStore lifetime", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "export-store-test-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("keeps each session in its own directory under the root (control)", async () => {
    const a = new ExportStore({ root });
    const b = new ExportStore({ root });

    const fileA = await a.reserve("x.json");
    const fileB = await b.reserve("x.json");

    expect(path.dirname(path.dirname(fileA))).toBe(root);
    expect(path.dirname(fileA)).not.toBe(path.dirname(fileB));
    expect(await readdir(root)).toHaveLength(2);

    await a.dispose();
    expect(await readdir(root)).toEqual([path.basename(path.dirname(fileB))]);
    await b.dispose();
  });

  // An export still running when its session closes used to call publish, which made a
  // new directory that nothing removed.
  it("refuses to reserve or publish after dispose, and creates nothing", async () => {
    const store = new ExportStore({ root });
    await writeFile(await store.reserve("a.json"), "[]");
    await store.dispose();

    await expect(store.reserve("b.json")).rejects.toThrow(/closed/);
    await expect(store.publish("a.json")).rejects.toThrow(/closed/);
    expect(await readdir(root)).toEqual([]);
  });

  it("an export whose session closes midway fails and leaves nothing behind", async () => {
    const store = new ExportStore({ root });
    const client = createMockClient();
    client.makeRequest.mockImplementation(async () => {
      await store.dispose();
      return { MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: "1", title: "Movie A", type: "movie" }] } };
    });
    const tools = new PlexTools(client as unknown as PlexClient, { exportStore: store });

    await expect(tools.exportLibrary("1", "movie")).rejects.toBeInstanceOf(McpError);

    expect(store.list()).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  /** A Plex request that takes an event-loop turn, as every real one does. */
  function slowPlex() {
    const client = createMockClient();
    client.makeRequest.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: "1", title: "Movie A", type: "movie" }] } };
    });
    return client;
  }

  // The session can close between the path being reserved and the file being opened.
  // The export must fail, not hang on a destroyed stream, and must not bring the
  // directory back.
  it("an export whose session closes right after reserving fails and leaves nothing behind", { timeout: 3000 }, async () => {
    const store = new ExportStore({ root });
    const reserve = store.reserve.bind(store);
    vi.spyOn(store, "reserve").mockImplementationOnce(async (name: string) => {
      const filePath = await reserve(name);
      await store.dispose();
      return filePath;
    });
    const tools = new PlexTools(slowPlex() as unknown as PlexClient, { exportStore: store });

    await expect(tools.exportLibrary("1", "movie")).rejects.toBeInstanceOf(McpError);

    expect(await readdir(root)).toEqual([]);
  });

  it("removes the written file when it cannot be published", async () => {
    const store = new ExportStore({ root });
    vi.spyOn(store, "publish").mockRejectedValue(new Error("boom"));
    const tools = new PlexTools(slowPlex() as unknown as PlexClient, { exportStore: store });

    await expect(tools.exportLibrary("1", "movie")).rejects.toThrow(/Failed to export library: boom/);

    const [sessionDir] = await readdir(root);
    expect(await readdir(path.join(root, sessionDir))).toEqual([]);
  });

  // Something outside the server (a temp cleaner, an operator) can delete the files of a
  // session that is still live. The next export must work, not hang or fail for good.
  it("exports again after the session's directory was removed from outside", { timeout: 3000 }, async () => {
    const store = new ExportStore({ root });
    const tools = new PlexTools(slowPlex() as unknown as PlexClient, { exportStore: store });
    await tools.exportLibrary("1", "movie");
    const [sessionDir] = await readdir(root);
    await rm(path.join(root, sessionDir), { recursive: true });

    const response = await tools.exportLibrary("1", "movie");

    const [link] = response.resourceLinks!;
    expect(JSON.parse(await store.read(link.uri))).toHaveLength(1);
  });

  it("starts a new session's exports after the root itself was removed", async () => {
    await rm(root, { recursive: true });

    const filePath = await new ExportStore({ root }).reserve("a.json");

    expect(await exists(path.dirname(filePath))).toBe(true);
  });

  const permissions = async (dir: string) => (await stat(dir)).mode & 0o777;

  // Exports hold the user's library. mkdtemp makes directories only the owner can read,
  // and a directory brought back after an outside removal must be no more open than that.
  it.skipIf(process.platform === "win32")("keeps a replaced session directory, and a recreated root, private", async () => {
    const store = new ExportStore({ root });
    const first = path.dirname(await store.reserve("a.json"));
    expect(await permissions(first)).toBe(0o700);

    await rm(root, { recursive: true });
    const second = path.dirname(await store.reserve("a.json"));

    expect(await permissions(second)).toBe(0o700);
    expect(await permissions(root)).toBe(0o700);
  });

  // A directory at the old path that others can read may not be ours any more.
  it.skipIf(process.platform === "win32")("moves to a new directory, and forgets the old files, if the old one is no longer private", async () => {
    const store = new ExportStore({ root });
    const first = await store.reserve("a.json");
    await writeFile(first, "[]");
    await store.publish("a.json");
    await chmod(path.dirname(first), 0o755);

    const second = await store.reserve("b.json");

    expect(path.dirname(second)).not.toBe(path.dirname(first));
    expect(await permissions(path.dirname(second))).toBe(0o700);
    expect(store.list()).toEqual([]);
    // Still ours, so it is removed, not left for others to read.
    expect(await exists(path.dirname(first))).toBe(false);
  });

  it("a reserve still running when the session closes fails and leaves nothing behind", async () => {
    const store = new ExportStore({ root });
    await store.reserve("a.json");

    const pending = store.reserve("b.json");
    const disposing = store.dispose();

    await expect(pending).rejects.toThrow(/closed/);
    await disposing;
    expect(await readdir(root)).toEqual([]);
  });

  it("lets the same session try again after its directory could not be created", async () => {
    // A file where the root should be: creating the session directory fails.
    await rm(root, { recursive: true });
    await writeFile(root, "");
    const store = new ExportStore({ root });
    await expect(store.reserve("a.json")).rejects.toThrow();

    await rm(root);
    await mkdir(root);

    expect(await exists(path.dirname(await store.reserve("a.json")))).toBe(true);
  });
});

// Shutdown calls process.exit() while dispose() may still be deleting, and a crash in
// the close path runs no dispose at all. The exit handler is the backstop.
describe("ExportStore default root", () => {
  let onceSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    onceSpy = vi.spyOn(process, "once");
  });

  afterEach(() => {
    onceSpy.mockRestore();
  });

  const exitHandlers = () =>
    onceSpy.mock.calls.filter((call: unknown[]) => call[0] === "exit").map((call: unknown[]) => call[1] as () => void);

  it("registers nothing until an export is reserved (control: stdio never reserves)", async () => {
    const fresh = await import("../plex/export-store.js");
    new fresh.ExportStore();

    expect(exitHandlers()).toEqual([]);
  });

  it("puts every session under one directory and removes it, files included, on exit", async () => {
    const fresh = await import("../plex/export-store.js");
    const a = new fresh.ExportStore();
    const b = new fresh.ExportStore();
    const fileA = await a.reserve("a.json");
    const fileB = await b.reserve("b.json");
    await writeFile(fileA, "[]");
    const sharedRoot = path.dirname(path.dirname(fileA));

    expect(path.dirname(path.dirname(fileB))).toBe(sharedRoot);
    expect(exitHandlers()).toHaveLength(1);

    exitHandlers()[0]();

    expect(await exists(sharedRoot)).toBe(false);
  });

  // The old path is known to anyone who listed the temp directory, so it is not reused.
  it("makes a new shared directory if the old one was removed from outside", async () => {
    const fresh = await import("../plex/export-store.js");
    const first = path.dirname(path.dirname(await new fresh.ExportStore().reserve("a.json")));
    await rm(first, { recursive: true });

    const second = path.dirname(path.dirname(await new fresh.ExportStore().reserve("a.json")));

    expect(second).not.toBe(first);
    expect(await exists(first)).toBe(false);
    for (const handler of exitHandlers()) handler();
    expect(await exists(second)).toBe(false);
  });

  // Each replaced root used to add an exit listener, until Node warned about too many.
  it("keeps one exit handler across replaced roots and removes all of them on exit", async () => {
    const fresh = await import("../plex/export-store.js");
    const oldFile = await new fresh.ExportStore().reserve("a.json");
    const first = path.dirname(path.dirname(oldFile));
    // No longer private, so the next session gets a new root. The old session's file stays.
    await chmod(first, 0o755);

    const second = path.dirname(path.dirname(await new fresh.ExportStore().reserve("b.json")));

    expect(second).not.toBe(first);
    expect(await exists(oldFile)).toBe(true);
    expect(exitHandlers()).toHaveLength(1);
    exitHandlers()[0]();
    expect(await exists(first)).toBe(false);
    expect(await exists(second)).toBe(false);
  });

  // One failure to create the shared directory must not fail every later export.
  it("tries again after the shared directory could not be created", async () => {
    const fresh = await import("../plex/export-store.js");
    const realTmp = process.env.TMPDIR;
    process.env.TMPDIR = path.join(tmpdir(), `export-store-missing-${process.pid}`);
    try {
      await expect(new fresh.ExportStore().reserve("a.json")).rejects.toThrow(/ENOENT/);
    } finally {
      if (realTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = realTmp;
    }

    const filePath = await new fresh.ExportStore().reserve("a.json");

    expect(await exists(path.dirname(filePath))).toBe(true);
    exitHandlers()[0]();
    expect(await exists(path.dirname(path.dirname(filePath)))).toBe(false);
  });
});

// #246 item 6: nothing removed the directory of a process that was killed.
describe("export lifetime", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const NOW = Date.UTC(2030, 0, 15);
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "export-store-sweep-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Gives a file or directory this modification time, `daysAgo` before NOW. */
  const age = (target: string, daysAgo: number) => {
    const when = new Date(NOW - daysAgo * DAY_MS);
    return utimes(target, when, when);
  };

  async function writeAged(file: string, daysAgo: number) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "[]");
    await age(file, daysAgo);
  }

  it("takes the lifetime from PLEX_EXPORT_MAX_AGE_SECONDS, 7 days by default", () => {
    const saved = process.env.PLEX_EXPORT_MAX_AGE_SECONDS;
    try {
      delete process.env.PLEX_EXPORT_MAX_AGE_SECONDS;
      expect(new ExportStore().maxAgeMs).toBe(7 * DAY_MS);
      process.env.PLEX_EXPORT_MAX_AGE_SECONDS = "60";
      expect(new ExportStore().maxAgeMs).toBe(60_000);
    } finally {
      if (saved === undefined) delete process.env.PLEX_EXPORT_MAX_AGE_SECONDS;
      else process.env.PLEX_EXPORT_MAX_AGE_SECONDS = saved;
    }
  });

  it("clamps the lifetime to 30 days", () => {
    const saved = process.env.PLEX_EXPORT_MAX_AGE_SECONDS;
    const lifetime = (value: string) => {
      process.env.PLEX_EXPORT_MAX_AGE_SECONDS = value;
      return new ExportStore().maxAgeMs;
    };
    try {
      expect(lifetime(String(30 * 24 * 60 * 60))).toBe(30 * DAY_MS);
      expect(lifetime("99999999999")).toBe(30 * DAY_MS);
    } finally {
      if (saved === undefined) delete process.env.PLEX_EXPORT_MAX_AGE_SECONDS;
      else process.env.PLEX_EXPORT_MAX_AGE_SECONDS = saved;
    }
  });

  it("a store forgets and deletes an export once it is older than the lifetime", async () => {
    let clock = NOW;
    const store = new ExportStore({ root: dir, maxAgeMs: 7 * DAY_MS, now: () => clock });
    try {
      const filePath = await store.reserve("a.json");
      await writeAged(filePath, 0);
      const file = await store.publish("a.json");

      clock += 7 * DAY_MS;
      expect(store.list()).toEqual([file]);

      clock += 1;
      expect(store.list()).toEqual([]);
      await expect(store.read(file.uri)).rejects.toThrow(/Unknown resource/);
      await vi.waitFor(async () => expect(await exists(filePath)).toBe(false));
    } finally {
      await store.dispose();
    }
  });

  it("deletes expired files and the directories they leave empty, from every process's directory", async () => {
    const killed = path.join(dir, "plex-mcp-exports-killed");
    const live = path.join(dir, "plex-mcp-exports-live");
    const unrelated = path.join(dir, "something-else");
    await writeAged(path.join(killed, "session-a", "old.json"), 8);
    await writeAged(path.join(live, "session-b", "old.json"), 8);
    await writeAged(path.join(live, "session-b", "new.json"), 1);
    await writeAged(path.join(unrelated, "old.json"), 30);
    // Creating entries moved the directories' own times; put them back.
    for (const target of [path.join(killed, "session-a"), killed, path.join(live, "session-b"), live]) {
      await age(target, 8);
    }

    await sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS, now: () => NOW });

    expect(await exists(killed)).toBe(false);
    expect(await readdir(path.join(live, "session-b"))).toEqual(["new.json"]);
    expect(await exists(path.join(unrelated, "old.json"))).toBe(true);
  });

  it("keeps a recent empty directory, which a live session may be about to write to", async () => {
    const fresh = path.join(dir, "plex-mcp-exports-fresh", "session-c");
    await mkdir(fresh, { recursive: true });
    await age(fresh, 1);
    await age(path.dirname(fresh), 1);

    await sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS, now: () => NOW });

    expect(await exists(fresh)).toBe(true);
  });

  it("startExportSweeper sweeps the temp directory at once", async () => {
    const fresh = await import("../plex/export-store.js");
    const killed = path.join(dir, "plex-mcp-exports-killed");
    const old = new Date(Date.now() - 8 * DAY_MS);
    await mkdir(path.join(killed, "session-a"), { recursive: true });
    await writeFile(path.join(killed, "session-a", "old.json"), "[]");
    for (const target of [path.join(killed, "session-a", "old.json"), path.join(killed, "session-a"), killed]) {
      await utimes(target, old, old);
    }
    const realTmp = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    try {
      fresh.startExportSweeper();
      await vi.waitFor(async () => expect(await exists(killed)).toBe(false));
    } finally {
      fresh.stopExportSweeper();
      if (realTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = realTmp;
    }
  });

  it("startExportSweeper schedules the next sweep only once the current one has finished", async () => {
    const fresh = await import("../plex/export-store.js");
    await mkdir(path.join(dir, "plex-mcp-exports-busy", "session-a"), { recursive: true });
    const realTmp = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      fresh.startExportSweeper();
      // The first sweep is still reading the directory: nothing is scheduled yet.
      expect(vi.getTimerCount()).toBe(0);
      // The sweep reads the real filesystem, which can take many turns of the event loop
      // while other test files run, so wait on the clock, which fake timers leave alone.
      const deadline = Date.now() + 10_000;
      while (vi.getTimerCount() === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(vi.getTimerCount()).toBe(1);

      fresh.stopExportSweeper();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fresh.stopExportSweeper();
      vi.useRealTimers();
      if (realTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = realTmp;
    }
  });

  it("keeps an old, empty session directory of a live store, which reserve() may just have handed out", async () => {
    const root = path.join(dir, "plex-mcp-exports-live");
    const store = new ExportStore({ root });
    try {
      const sessionDir = path.dirname(await store.reserve("a.json"));
      await age(sessionDir, 8);
      await age(root, 8);

      await sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS, now: () => NOW });

      expect(await exists(sessionDir)).toBe(true);
    } finally {
      await store.dispose();
    }
  });

  // #2 of the export-limits review: another server's sweep removed an old, empty session
  // directory between reserve() and the export opening its file there.
  it("another server's sweep keeps the directory of an export that reserve() handed out", async () => {
    const root = path.join(dir, "plex-mcp-exports-other");
    const store = new ExportStore({ root });
    try {
      const filePath = await store.reserve("a.json");
      await age(filePath, 0);
      await age(path.dirname(filePath), 8);
      await age(root, 8);
      // A separate module instance has its own live directories, as another process would.
      vi.resetModules();
      const other = await import("../plex/export-store.js");

      await other.sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS, now: () => NOW });

      expect(await exists(filePath)).toBe(true);
    } finally {
      await store.dispose();
    }
  });

  it.skipIf(process.geteuid?.() === 0)("goes on sweeping after an entry it cannot remove", async () => {
    const stuck = path.join(dir, "plex-mcp-exports-stuck", "session-a");
    const killed = path.join(dir, "plex-mcp-exports-killed");
    await writeAged(path.join(stuck, "old.json"), 8);
    await writeAged(path.join(killed, "session-b", "old.json"), 8);
    for (const target of [path.join(killed, "session-b"), killed]) await age(target, 8);
    await chmod(stuck, 0o500);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS, now: () => NOW });

      expect(await exists(killed)).toBe(false);
      expect(await exists(path.join(stuck, "old.json"))).toBe(true);
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
      await chmod(stuck, 0o700);
    }
  });

  it("does not follow links out of an export directory", async () => {
    const outside = path.join(dir, "outside");
    await writeAged(path.join(outside, "old.json"), 30);
    const root = path.join(dir, "plex-mcp-exports-linked");
    await mkdir(root);
    await symlink(outside, path.join(root, "session-link"));

    await sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS, now: () => NOW });

    expect(await exists(path.join(outside, "old.json"))).toBe(true);
  });

  // #258 (a): a sweep with a short lifetime deleted another server's two-minute-old export.
  describe("a sweeper judges a directory by the lifetime its name declares", () => {
    const MINUTE_DAYS = 1 / (24 * 60);

    it("keeps another server's export that is still within that server's longer lifetime", async () => {
      const file = path.join(dir, "plex-mcp-exports-604800-aaaaaa", "session-a", "kept.json");
      await writeAged(file, 2 * MINUTE_DAYS);

      await sweepExpiredExports({ dir, maxAgeMs: 60_000, now: () => NOW });

      expect(await exists(file)).toBe(true);
    });

    it("deletes an export past the declared lifetime, even when the sweeper's own is longer", async () => {
      const file = path.join(dir, "plex-mcp-exports-60-bbbbbb", "session-a", "old.json");
      await writeAged(file, 2 * MINUTE_DAYS);

      await sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS, now: () => NOW });

      expect(await exists(file)).toBe(false);
    });

    it("clamps a declared lifetime to 30 days", async () => {
      const expired = path.join(dir, "plex-mcp-exports-99999999999-dddddd", "session-a", "old.json");
      const kept = path.join(dir, "plex-mcp-exports-99999999999-dddddd", "session-a", "kept.json");
      await writeAged(expired, 31);
      await writeAged(kept, 29);

      await sweepExpiredExports({ dir, maxAgeMs: 60_000, now: () => NOW });

      expect(await exists(expired)).toBe(false);
      expect(await exists(kept)).toBe(true);
    });

    it("clamps a declared lifetime too large to be a safe integer", async () => {
      const root = "plex-mcp-exports-99999999999999999999999-eeeeee";
      const expired = path.join(dir, root, "session-a", "old.json");
      const kept = path.join(dir, root, "session-a", "kept.json");
      await writeAged(expired, 31);
      await writeAged(kept, 29);

      await sweepExpiredExports({ dir, maxAgeMs: 60_000, now: () => NOW });

      expect(await exists(expired)).toBe(false);
      expect(await exists(kept)).toBe(true);
    });

    it("uses its own lifetime for a directory that declares none", async () => {
      const file = path.join(dir, "plex-mcp-exports-cccccc", "session-a", "old.json");
      await writeAged(file, 2 * MINUTE_DAYS);

      await sweepExpiredExports({ dir, maxAgeMs: 60_000, now: () => NOW });

      expect(await exists(file)).toBe(false);
    });

    it.each([
      ["90", "90"],
      ["99999999999", String(30 * 24 * 60 * 60)],
    ])("names the process directory after the lifetime the server uses (%s)", async (setting, declared) => {
      const saved = process.env.PLEX_EXPORT_MAX_AGE_SECONDS;
      process.env.PLEX_EXPORT_MAX_AGE_SECONDS = setting;
      // The process directory is made once per module instance, with the setting of that moment.
      vi.resetModules();
      const fresh = await import("../plex/export-store.js");
      const store = new fresh.ExportStore();
      try {
        const root = path.dirname(path.dirname(await store.reserve("a.json")));
        expect(path.basename(root)).toMatch(new RegExp(`^plex-mcp-exports-${declared}-[A-Za-z0-9]{6}$`));
      } finally {
        await store.dispose();
        if (saved === undefined) delete process.env.PLEX_EXPORT_MAX_AGE_SECONDS;
        else process.env.PLEX_EXPORT_MAX_AGE_SECONDS = saved;
      }
    });
  });

  // Several servers on one machine can sweep the same temp directory in the same moment.
  describe("sweepers that run at the same time", () => {
    const MINUTE_DAYS = 1 / (24 * 60);
    const sweepAt = (maxAgeMs: number) => sweepExpiredExports({ dir, maxAgeMs, now: () => NOW });

    it("each keep what the owning server still serves, whichever lifetime the sweeper has", async () => {
      const long = path.join(dir, "plex-mcp-exports-604800-aaaaaa", "session-a", "long.json");
      const short = path.join(dir, "plex-mcp-exports-60-bbbbbb", "session-a", "short.json");
      await writeAged(long, 2 * MINUTE_DAYS);
      await writeAged(short, 2 * MINUTE_DAYS);

      await Promise.all([sweepAt(60_000), sweepAt(7 * DAY_MS), sweepAt(60_000), sweepAt(1_000)]);

      expect(await exists(long)).toBe(true);
      expect(await exists(short)).toBe(false);
    });

    it("delete the same expired files and directories without failing or logging an error", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const expired: string[] = [];
        const kept: string[] = [];
        for (let root = 0; root < 3; root++) {
          for (let session = 0; session < 4; session++) {
            const sessionDir = path.join(dir, `plex-mcp-exports-86400-r${root}`, `session-${session}`);
            for (let file = 0; file < 5; file++) {
              const old = path.join(sessionDir, `old-${file}.json`);
              await writeAged(old, 2);
              expired.push(old);
            }
            const fresh = path.join(sessionDir, "fresh.json");
            await writeAged(fresh, 0);
            kept.push(fresh);
          }
        }

        await expect(Promise.all(Array.from({ length: 8 }, () => sweepAt(DAY_MS)))).resolves.toBeDefined();

        for (const file of expired) expect(await exists(file)).toBe(false);
        for (const file of kept) expect(await exists(file)).toBe(true);
        expect(logged).not.toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    });

    it("remove an old, empty directory once, and leave a directory that gained a file", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const empty = path.join(dir, "plex-mcp-exports-86400-empty", "session-a");
        await mkdir(empty, { recursive: true });
        await age(empty, 2);
        await age(path.dirname(empty), 2);
        const busy = path.join(dir, "plex-mcp-exports-86400-busy", "session-a");
        await mkdir(busy, { recursive: true });
        await age(busy, 2);
        await age(path.dirname(busy), 2);
        await writeAged(path.join(busy, "fresh.json"), 0);
        await age(busy, 2);

        await Promise.all(Array.from({ length: 6 }, () => sweepAt(DAY_MS)));

        expect(await exists(path.dirname(empty))).toBe(false);
        expect(await exists(path.join(busy, "fresh.json"))).toBe(true);
        expect(logged).not.toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    });

    it("do not delete an export that is still being written, and it can be published afterwards", async () => {
      const root = path.join(dir, "plex-mcp-exports-60-writer");
      const store = new ExportStore({ root, maxAgeMs: 60_000 });
      try {
        const reserved = await store.reserve("a.json");
        await writeFile(reserved, "[1]\n");
        // Older than the lifetime, but touched within the stale time.
        await age(reserved, 2 * MINUTE_DAYS);

        await Promise.all(Array.from({ length: 6 }, () => sweepAt(60_000)));

        expect(await exists(reserved)).toBe(true);
        const file = await store.publish("a.json");
        expect(await store.read(file.uri)).toBe("[1]\n");
      } finally {
        await store.dispose();
      }
    });
  });

  // #258 (b): a file reserved but still being written was deleted once its last write was
  // older than the lifetime, which a short lifetime and a slow page request make likely.
  describe("an export still being written", () => {
    const MINUTE_DAYS = 1 / (24 * 60);
    let store: ExportStore;
    let root: string;

    beforeEach(() => {
      root = path.join(dir, "plex-mcp-exports-test");
      store = new ExportStore({ root });
    });

    afterEach(async () => {
      await store.dispose();
    });

    it("is written to a .part file that is neither listed nor readable, and renamed by publish()", async () => {
      const reserved = await store.reserve("a.json");
      await writeFile(reserved, "[1]\n");

      expect(path.basename(reserved)).toBe("a.json.part");
      expect(store.list()).toEqual([]);
      await expect(store.read("plex-export:///a.json")).rejects.toThrow(/Unknown resource/);

      const file = await store.publish("a.json");

      expect(await exists(reserved)).toBe(false);
      expect(await readdir(path.dirname(reserved))).toEqual(["a.json"]);
      expect(await store.read(file.uri)).toBe("[1]\n");
    });

    it("survives a sweep whose lifetime it is older than, while its server keeps it fresh", async () => {
      const reserved = await store.reserve("a.json");
      await age(reserved, 2 * MINUTE_DAYS);

      await sweepExpiredExports({ dir, maxAgeMs: 60_000, now: () => NOW });

      expect(await exists(reserved)).toBe(true);
    });

    it("is deleted once nothing has touched it for the stale time, as a dead server leaves it", async () => {
      const reserved = await store.reserve("a.json");
      await age(reserved, 11 * MINUTE_DAYS);

      await sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS, now: () => NOW });

      expect(await exists(reserved)).toBe(false);
    });

    it("is kept fresh by the heartbeat until it is stopped", async () => {
      const reserved = await store.reserve("a.json");
      // The real clock here, because the heartbeat touches the file with it.
      const makeOld = () => utimes(reserved, new Date(Date.now() - DAY_MS), new Date(Date.now() - DAY_MS));
      await makeOld();
      const stop = startExportHeartbeat(reserved, 10);
      try {
        await vi.waitFor(async () => expect((await stat(reserved)).mtimeMs).toBeGreaterThan(Date.now() - 60_000));
      } finally {
        stop();
      }
      // A touch still in flight when the heartbeat stopped must land before the next check.
      await new Promise((resolve) => setTimeout(resolve, 50));
      await makeOld();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect((await stat(reserved)).mtimeMs).toBeLessThan(Date.now() - 60_000);
    });

    it("beats twice per page wait, but at least every tenth of the stale time", () => {
      const saved = process.env.PLEX_EXPORT_TIMEOUT_SECONDS;
      try {
        expect(EXPORT_PART_STALE_MS).toBe(300_000);
        delete process.env.PLEX_EXPORT_TIMEOUT_SECONDS;
        expect(exportHeartbeatIntervalMs()).toBe(30_000);
        process.env.PLEX_EXPORT_TIMEOUT_SECONDS = "20";
        expect(exportHeartbeatIntervalMs()).toBe(10_000);
        // A page timeout longer than the stale time allows cannot slow the heartbeat down.
        process.env.PLEX_EXPORT_TIMEOUT_SECONDS = "600";
        expect(exportHeartbeatIntervalMs()).toBe(30_000);
      } finally {
        if (saved === undefined) delete process.env.PLEX_EXPORT_TIMEOUT_SECONDS;
        else process.env.PLEX_EXPORT_TIMEOUT_SECONDS = saved;
      }
    });

    it("does not fail the heartbeat when the file is gone", async () => {
      const reserved = await store.reserve("a.json");
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      await rm(reserved);
      const stop = startExportHeartbeat(reserved, 10);
      try {
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(logged).not.toHaveBeenCalled();
      } finally {
        stop();
        logged.mockRestore();
      }
    });

    it("reports an error other than a missing file once, then stops", async () => {
      const reserved = await store.reserve("a.json");
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      // A file is not a directory, so touching a path below it fails with ENOTDIR on every beat.
      const stop = startExportHeartbeat(path.join(reserved, "below"), 10);
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(logged).toHaveBeenCalledTimes(1);
      } finally {
        stop();
        logged.mockRestore();
      }
    });
  });
});

describe("registerExportResources", () => {
  let store: ExportStore;
  let server: Server;
  let client: Client;

  async function connect(target: ExportStore) {
    store = target;
    server = new Server({ name: "test", version: "0" }, { capabilities: { tools: {} } });
    registerExportResources(server, store);
    client = new Client({ name: "test-client", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  }

  beforeEach(async () => {
    await connect(new ExportStore({ root: fileRoot }));
  });

  afterEach(async () => {
    await client.close();
    await store.dispose();
  });

  it("advertises resources, lists and reads an export over MCP", async () => {
    expect(client.getServerCapabilities()?.resources).toBeDefined();
    await writeFile(await store.reserve("a.json"), '[{"ratingKey":"1"}]\n');
    const file = await store.publish("a.json");

    const listed = await client.listResources();
    expect(listed.resources).toEqual([expect.objectContaining({ uri: file.uri, mimeType: "application/json" })]);

    const read = await client.readResource({ uri: file.uri });
    expect(read.contents).toEqual([{ uri: file.uri, mimeType: "application/json", text: '[{"ratingKey":"1"}]\n' }]);
  });

  it("tells the client its list changed when an export is published, older ones evicted included", async () => {
    expect(client.getServerCapabilities()?.resources?.listChanged).toBe(true);
    const notified = vi.fn();
    client.setNotificationHandler(ResourceListChangedNotificationSchema, notified);

    await writeFile(await store.reserve("a.json"), "[]");
    await store.publish("a.json");

    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(1));
  });

  // #4 of the export-limits review: only publish() used to notify, so a client kept
  // listing exports that were gone.
  it("tells the client its list changed when an export expired", async () => {
    await client.close();
    await store.dispose();
    let clock = Date.now();
    await connect(new ExportStore({ root: fileRoot, maxAgeMs: 1000, now: () => clock }));
    const notified = vi.fn();
    client.setNotificationHandler(ResourceListChangedNotificationSchema, notified);
    await writeFile(await store.reserve("a.json"), "[]");
    await store.publish("a.json");
    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(1));

    clock += 2000;

    expect((await client.listResources()).resources).toEqual([]);
    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(2));
  });

  it("tells the client its list changed when an export's file was deleted from outside", async () => {
    const notified = vi.fn();
    client.setNotificationHandler(ResourceListChangedNotificationSchema, notified);
    const filePath = await store.reserve("a.json");
    await writeFile(filePath, "[]");
    const file = await store.publish("a.json");
    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(1));

    await rm(publishedPath(filePath));

    await expect(client.readResource({ uri: file.uri })).rejects.toThrow(/Unknown resource/);
    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(2));
  });

  it.skipIf(process.platform === "win32")(
    "tells the client its list changed when the session's directory was replaced",
    async () => {
      const notified = vi.fn();
      client.setNotificationHandler(ResourceListChangedNotificationSchema, notified);
      const filePath = await store.reserve("a.json");
      await writeFile(filePath, "[]");
      await store.publish("a.json");
      await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(1));

      // No longer private, so the store gives it up, and its exports with it.
      await chmod(path.dirname(filePath), 0o755);
      await store.reserve("b.json");

      expect(store.list()).toEqual([]);
      await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(2));
    }
  );

  it("returns an error for an unknown resource", async () => {
    await expect(client.readResource({ uri: "plex-export:///missing.json" })).rejects.toThrow(/Unknown resource/);
  });

  it("removes the session's files when the session closes", async () => {
    const filePath = await store.reserve("a.json");
    await mkdir(path.dirname(filePath), { recursive: true });

    await client.close();
    await vi.waitFor(async () => expect(await exists(path.dirname(filePath))).toBe(false));
  });
});

// The review of #244 found the directory was removed only when the client sent DELETE.
describe("a session's exports over the real HTTP handler", () => {
  let root: string;
  let httpServer: HttpServer;
  let baseUrl: string;
  let clock: number;
  let sessions: SessionStore;
  let exportStore: ExportStore;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "export-store-http-"));
    clock = 1_000_000;
    sessions = new SessionStore({ idleTimeoutMs: 300_000, now: () => clock });
    const handler = createMcpRequestHandler({
      getServer: () => {
        const server = new Server({ name: "test", version: "0" }, { capabilities: { tools: {} } });
        exportStore = new ExportStore({ root });
        registerExportResources(server, exportStore);
        return server;
      },
      serverName: "test",
      store: sessions,
    });
    httpServer = createServer(handler);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "initialize",
        id: 1,
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1.0" } },
      }),
    });
    expect(response.status).toBe(200);
    await writeFile(await exportStore.reserve("a.json"), "[]");
    await exportStore.publish("a.json");
  });

  afterEach(async () => {
    sessions.closeAll();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  it("are kept while the session is live (control)", async () => {
    clock += 299_000;
    expect(sessions.sweep()).toEqual([]);

    expect(await readdir(root)).toHaveLength(1);
    expect(exportStore.list()).toHaveLength(1);
  });

  it("are removed when the idle sweeper expires the session", async () => {
    clock += 300_001;
    expect(sessions.sweep()).toHaveLength(1);

    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]));
  });

  it("are removed when every session is closed at shutdown", async () => {
    sessions.closeAll();

    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]));
  });
});

describe("export_library over HTTP (export store)", () => {
  const movie = { ratingKey: "1", title: "Movie A", year: 2001, type: "movie", guid: "plex://movie/a" };
  let client: ReturnType<typeof createMockClient>;
  let store: ExportStore;
  let tools: PlexTools;

  beforeEach(() => {
    client = createMockClient();
    client.makeRequest.mockResolvedValue({ MediaContainer: { totalSize: 1, Metadata: [movie] } });
    store = new ExportStore({ root: fileRoot });
    tools = new PlexTools(client as unknown as PlexClient, { exportStore: store });
  });

  afterEach(async () => {
    await store.dispose();
  });

  it("returns a resource link instead of a server path, and the link serves the records", async () => {
    const response = await tools.exportLibrary("1", "movie", "ignored.json");

    const summary = JSON.parse(response.content[0].text);
    expect(summary).toMatchObject({ exported: true, libraryKey: "1", type: "movie", totalExported: 1, totalSize: 1 });
    expect(summary.outputPath).toBeUndefined();

    expect(response.resourceLinks).toHaveLength(1);
    const [link] = response.resourceLinks!;
    expect(link).toMatchObject({ type: "resource_link", mimeType: "application/json" });
    expect(summary.resourceUri).toBe(link.uri);
    expect(JSON.parse(await store.read(link.uri))).toEqual([expect.objectContaining({ ratingKey: "1", title: "Movie A" })]);
  });

  // #246 item 2: names came from Date.now(), so two exports in one millisecond shared a file.
  it("gives concurrent exports of one library their own random file names", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const responses = await Promise.all([tools.exportLibrary("1", "movie"), tools.exportLibrary("1", "movie")]);
      const links = responses.map((response) => response.resourceLinks![0]);

      for (const link of links) {
        expect(link.name).toMatch(/^[A-Za-z0-9]{32}\.json$/);
        expect(JSON.parse(await store.read(link.uri))).toHaveLength(1);
      }
      expect(links[0].uri).not.toBe(links[1].uri);
      expect(store.list()).toHaveLength(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("stops an export larger than the session may keep, and leaves the older exports alone", async () => {
    const small = new ExportStore({ root: fileRoot, maxBytes: 1000 });
    const smallTools = new PlexTools(client as unknown as PlexClient, { exportStore: small });
    try {
      const first = (await smallTools.exportLibrary("1", "movie")).resourceLinks![0];
      const many = Array.from({ length: 50 }, (_, i) => ({ ...movie, ratingKey: String(i) }));
      client.makeRequest.mockResolvedValue({ MediaContainer: { totalSize: many.length, Metadata: many } });

      const failed = smallTools.exportLibrary("1", "movie");
      await expect(failed).rejects.toThrow(
        "Failed to export library: The export is larger than the 1000 bytes a session may keep"
      );
      // The client can raise the limit, so this is not reported as a server fault.
      await expect(failed).rejects.toMatchObject({ code: ErrorCode.InvalidRequest });
      expect(small.list().map((file) => file.uri)).toEqual([first.uri]);
      expect((await readdir(path.dirname(await small.reserve("x.json")))).sort()).toEqual([first.name, "x.json.part"].sort());
    } finally {
      await small.dispose();
    }
  });

  // #3 of the export-limits review: parallel exports could each take the session's whole
  // limit on disk before any publish() evicted anything.
  it("runs a session's exports one at a time, and a failed one does not hold up the next", async () => {
    let failFirst!: (error: Error) => void;
    client.makeRequest.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (failFirst = reject))
    );

    const first = tools.exportLibrary("1", "movie");
    const second = tools.exportLibrary("1", "movie");
    await vi.waitFor(() => expect(client.makeRequest).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.makeRequest).toHaveBeenCalledTimes(1);

    failFirst(new Error("plex down"));

    await expect(first).rejects.toThrow(/plex down/);
    const link = (await second).resourceLinks![0];
    expect(client.makeRequest).toHaveBeenCalledTimes(2);
    expect(store.list().map((file) => file.uri)).toEqual([link.uri]);
  });

  // A queued call the client gave up on used to run anyway and evict the exports before it.
  it("skips a queued export whose call was cancelled while it waited", async () => {
    let finishFirst!: (value: unknown) => void;
    client.makeRequest.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)));
    const cancel = new AbortController();

    const first = tools.exportLibrary("1", "movie");
    const second = tools.exportLibrary("1", "movie", undefined, undefined, cancel.signal);
    await vi.waitFor(() => expect(client.makeRequest).toHaveBeenCalledTimes(1));
    cancel.abort();
    finishFirst({ MediaContainer: { totalSize: 1, Metadata: [movie] } });

    const link = (await first).resourceLinks![0];
    await expect(second).rejects.toThrow("the request was cancelled");
    expect(client.makeRequest).toHaveBeenCalledTimes(1);
    expect(store.list().map((file) => file.uri)).toEqual([link.uri]);
  });

  // A cancelled export used to fetch every remaining page while the session's next export waited.
  it("aborts the page in flight when the call is cancelled, and the next export runs at once", async () => {
    const cancel = new AbortController();
    client.makeRequest
      .mockResolvedValueOnce({ MediaContainer: { totalSize: 3, Metadata: [movie] } })
      .mockImplementationOnce(
        (_endpoint: string, _params: unknown, _method: string, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new Error("canceled")));
          })
      );

    const cancelled = tools.exportLibrary("1", "movie", undefined, undefined, cancel.signal);
    await vi.waitFor(() => expect(client.makeRequest).toHaveBeenCalledTimes(2));
    cancel.abort();

    await expect(cancelled).rejects.toThrow("the request was cancelled");
    expect(client.makeRequest).toHaveBeenCalledTimes(2);
    const link = (await tools.exportLibrary("1", "movie")).resourceLinks![0];
    expect(store.list().map((file) => file.uri)).toEqual([link.uri]);
  });

  it("fetches no further page once the call is cancelled", async () => {
    const cancel = new AbortController();
    client.makeRequest.mockImplementationOnce(async () => {
      cancel.abort();
      return { MediaContainer: { totalSize: 3, Metadata: [movie] } };
    });

    await expect(tools.exportLibrary("1", "movie", undefined, undefined, cancel.signal)).rejects.toThrow(
      "the request was cancelled"
    );
    expect(client.makeRequest).toHaveBeenCalledTimes(1);
  });

  describe("does not show the client a server path when the filesystem fails", () => {
    const generic = "Failed to export library: the server could not write the export file";
    let logged: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => {
      logged.mockRestore();
    });

    it("when no export file can be created", async () => {
      const notADir = path.join(fileRoot, "not-a-directory");
      await writeFile(notADir, "");
      const broken = new ExportStore({ root: notADir });
      try {
        const failed = new PlexTools(client as unknown as PlexClient, { exportStore: broken }).exportLibrary("1", "movie");
        await expect(failed).rejects.toThrow(generic);
        // The details go to the server's log instead.
        expect(String(logged.mock.calls[0][1])).toContain(notADir);
      } finally {
        await broken.dispose();
        await rm(notADir, { force: true });
      }
    });

    it("when the export file is gone before it is published", async () => {
      client.makeRequest.mockImplementationOnce(async () => {
        for (const name of await readdir(fileRoot, { recursive: true })) {
          if (/[A-Za-z0-9]{32}\.json\.part$/.test(name)) await rm(path.join(fileRoot, name));
        }
        return { MediaContainer: { totalSize: 1, Metadata: [movie] } };
      });

      const failed = tools.exportLibrary("1", "movie");
      await expect(failed).rejects.toThrow(generic);
      await expect(failed).rejects.not.toThrow(fileRoot);
    });
  });

  it("does not publish an export whose call was cancelled while it was written", async () => {
    const small = new ExportStore({ root: fileRoot, maxBytes: 200 });
    const smallTools = new PlexTools(client as unknown as PlexClient, { exportStore: small });
    try {
      const kept = (await smallTools.exportLibrary("1", "movie")).resourceLinks![0];
      const cancel = new AbortController();
      client.makeRequest.mockImplementationOnce(async () => {
        cancel.abort();
        return { MediaContainer: { totalSize: 1, Metadata: [movie] } };
      });

      await expect(smallTools.exportLibrary("1", "movie", undefined, undefined, cancel.signal)).rejects.toThrow(
        "the request was cancelled"
      );

      // Publishing it would have evicted the first export, as both do not fit in 200 bytes.
      expect(small.list().map((file) => file.uri)).toEqual([kept.uri]);
      // The cancelled export's file was removed, not left behind unlisted.
      const files = (await readdir(fileRoot, { recursive: true })).filter((name) => name.endsWith(".json"));
      expect(files.map((name) => path.basename(name))).toEqual([kept.name]);
    } finally {
      await small.dispose();
    }
  });

  it("does not write under ./exports, even when outputPath is given", async () => {
    await tools.exportLibrary("1", "movie", "http-mode-test.json");
    expect(await exists(path.resolve(process.cwd(), "exports", "http-mode-test.json"))).toBe(false);
  });

  it("publishes nothing when the export fails", async () => {
    client.makeRequest.mockRejectedValue(new Error("plex down"));
    await expect(tools.exportLibrary("1", "movie")).rejects.toThrow(/Failed to export library|plex down/);
    expect(store.list()).toEqual([]);
  });

  it("still validates the library key", async () => {
    await expect(tools.exportLibrary("../x")).rejects.toThrow(/numeric Plex ID/);
  });

  it("without a store (stdio) names a file after its library and time, uniquely within one millisecond", async () => {
    const stdioTools = new PlexTools(client as unknown as PlexClient);
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const files: string[] = [];
    try {
      const responses = await Promise.all([stdioTools.exportLibrary("1", "movie"), stdioTools.exportLibrary("1", "movie")]);
      files.push(...responses.map((response) => JSON.parse(response.content[0].text).outputPath as string));

      for (const file of files) {
        expect(path.basename(file)).toMatch(/^library_1_1700000000000_[A-Za-z0-9]{6}\.json$/);
        expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
      }
      expect(files[0]).not.toBe(files[1]);
    } finally {
      vi.restoreAllMocks();
      await Promise.all(files.map((file) => rm(file, { force: true })));
    }
  });

  it("without a store (stdio) keeps writing a file and returns its path with no links", async () => {
    const stdioTools = new PlexTools(client as unknown as PlexClient);
    const name = `export-store-stdio-${process.pid}.json`;
    const file = path.resolve(process.cwd(), "exports", name);
    try {
      const response = await stdioTools.exportLibrary("1", "movie", name);
      expect(JSON.parse(response.content[0].text).outputPath).toBe(file);
      expect(response.resourceLinks).toBeUndefined();
      expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
    } finally {
      await rm(file, { force: true });
    }
  });
});

describe("toWireResponse", () => {
  const link = { type: "resource_link" as const, uri: "plex-export:///a.json", name: "a.json" };

  it.each(["2025-06-18", "2025-11-25"])("appends resource links to content and drops the internal field on %s", (version) => {
    const wire = toWireResponse({ content: [{ type: "text", text: "x" }], resourceLinks: [link] }, version);
    expect(wire).toEqual({ content: [{ type: "text", text: "x" }, link] });
  });

  // #246 item 4: a client from before resource_link (SDK 1.12.3, protocol 2025-03-26)
  // rejected the whole tool result over the one block it did not know.
  it.each(["2024-11-05", "2025-03-26"])("sends no resource links to a client on %s", (version) => {
    const wire = toWireResponse({ content: [{ type: "text", text: "x" }], resourceLinks: [link] }, version);
    expect(wire).toEqual({ content: [{ type: "text", text: "x" }] });
  });

  it("leaves responses without links unchanged", () => {
    const response = { content: [{ type: "text", text: "x" }] };
    expect(toWireResponse(response, "2025-06-18")).toEqual(response);
  });
});

describe("protocolVersionOf", () => {
  it("reads the version a client sends with each HTTP request", () => {
    expect(protocolVersionOf({ headers: { "mcp-protocol-version": "2025-06-18" } })).toBe("2025-06-18");
  });

  it("assumes 2025-03-26 when the header is missing, as the spec says", () => {
    expect(protocolVersionOf({ headers: {} })).toBe("2025-03-26");
  });

  it("assumes 2025-03-26 over stdio, which has no headers", () => {
    expect(protocolVersionOf(undefined)).toBe("2025-03-26");
  });
});
