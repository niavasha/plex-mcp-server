import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as FsPromises from "node:fs/promises";
import path from "node:path";

// #258: sweepers of different servers run at the same time over one temp directory. Two
// Promise.all calls rarely hit the gaps between one sweeper's file system calls, so these
// tests stop a sweeper inside a call, let another one finish, and then let the first one
// go on. Each test also checks that the hook ran, so it cannot pass without the race.
// node:fs/promises is wrapped: each function is the real one unless a test swaps it.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    rm: vi.fn(actual.rm),
    rmdir: vi.fn(actual.rmdir),
  };
});

const fs = await import("node:fs/promises");
const real = await vi.importActual<typeof FsPromises>("node:fs/promises");
const { tmpdir } = await import("node:os");
const { startExportHeartbeat, sweepExpiredExports } = await import("../plex/export-store.js");

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2030, 0, 15);

describe.skipIf(process.platform === "win32")("sweepers that run at the same time, stopped inside a call", () => {
  let dir: string;
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    dir = await real.mkdtemp(path.join(tmpdir(), "export-sweeper-races-"));
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.mocked(fs.lstat).mockImplementation(real.lstat);
    vi.mocked(fs.rm).mockImplementation(real.rm);
    vi.mocked(fs.rmdir).mockImplementation(real.rmdir);
    logged.mockRestore();
    await real.rm(dir, { recursive: true, force: true });
  });

  const sweep = () => sweepExpiredExports({ dir, maxAgeMs: DAY_MS, now: () => NOW });

  /** A file or directory last modified `daysAgo` before NOW. */
  async function age(target: string, daysAgo: number) {
    const when = new Date(NOW - daysAgo * DAY_MS);
    await real.utimes(target, when, when);
  }

  /** An expired export in a directory that is also old, so that a sweep removes all of it. */
  async function makeExpired(): Promise<{ root: string; session: string; file: string }> {
    const root = path.join(dir, "plex-mcp-exports-86400-aaaaaa");
    const session = path.join(root, "session-a");
    const file = path.join(session, "old.json");
    await real.mkdir(session, { recursive: true });
    await real.writeFile(file, "[]");
    await age(file, 2);
    await age(session, 2);
    await age(root, 2);
    return { root, session, file };
  }

  /** Stops the first call that `matches`, until release() is called. Later calls go through. */
  function holdFirst(
    mocked: ReturnType<typeof vi.fn>,
    realImpl: (target: string, ...rest: unknown[]) => unknown,
    matches: (target: string) => boolean
  ) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const held = new Promise<void>((resolve) => (reached = resolve));
    let taken = false;
    mocked.mockImplementation(async (target: string, ...rest: unknown[]) => {
      if (!taken && matches(String(target))) {
        taken = true;
        reached();
        await gate;
      }
      return realImpl(target, ...rest);
    });
    return { held, release, wasHeld: () => taken };
  }

  it("lets a sweeper whose file another sweeper already removed finish quietly", async () => {
    const { file, root } = await makeExpired();
    // Sweeper A is stopped just before its rm. Sweeper B removes the file, and the empty directories.
    const hold = holdFirst(vi.mocked(fs.rm), real.rm as never, (target) => target === file);

    const first = sweep();
    await hold.held;
    await sweep();
    expect(await real.stat(root).catch(() => null)).toBeNull();
    hold.release();

    await expect(first).resolves.toBeUndefined();
    expect(hold.wasHeld()).toBe(true);
    expect(logged).not.toHaveBeenCalled();
  });

  it("lets a sweeper whose file and directories vanish between listing and checking them finish quietly", async () => {
    const { file, root } = await makeExpired();
    // Sweeper A has listed the directory and is stopped before it checks the file.
    const hold = holdFirst(vi.mocked(fs.lstat), real.lstat as never, (target) => target === file);

    const first = sweep();
    await hold.held;
    await sweep();
    expect(await real.stat(root).catch(() => null)).toBeNull();
    hold.release();

    await expect(first).resolves.toBeUndefined();
    expect(hold.wasHeld()).toBe(true);
    expect(logged).not.toHaveBeenCalled();
  });

  it("lets a sweeper whose empty directory another sweeper already removed finish quietly", async () => {
    const { session, root } = await makeExpired();
    await real.rm(path.join(session, "old.json"));
    await age(session, 2);
    await age(root, 2);
    // Sweeper A is stopped just before it removes the empty session directory.
    const hold = holdFirst(vi.mocked(fs.rmdir), real.rmdir as never, (target) => target === session);

    const first = sweep();
    await hold.held;
    await sweep();
    expect(await real.stat(root).catch(() => null)).toBeNull();
    hold.release();

    await expect(first).resolves.toBeUndefined();
    expect(hold.wasHeld()).toBe(true);
    expect(logged).not.toHaveBeenCalled();
  });

  it("does not remove a directory that gained a file after a sweeper listed it as empty", async () => {
    const { session, root } = await makeExpired();
    await real.rm(path.join(session, "old.json"));
    await age(session, 2);
    await age(root, 2);
    // Sweeper A is stopped just before rmdir. Meanwhile a server reserves a file in the directory.
    const hold = holdFirst(vi.mocked(fs.rmdir), real.rmdir as never, (target) => target === session);

    const first = sweep();
    await hold.held;
    const newcomer = path.join(session, "new.json.part");
    await real.writeFile(newcomer, "[");
    hold.release();

    await expect(first).resolves.toBeUndefined();
    expect(hold.wasHeld()).toBe(true);
    // rmdir refuses a directory that is not empty, so the file is still there.
    expect(await real.readFile(newcomer, "utf8")).toBe("[");
    expect(logged).not.toHaveBeenCalled();
  });

  // A .part file that is stale is indistinguishable from a dead server's, so the sweeper
  // deletes it even if the heartbeat touches it between the sweeper's check and its delete.
  // This pins that down: the export then fails, and the heartbeat does not log or crash.
  it("deletes a stale .part file even when the heartbeat touches it just before the delete", async () => {
    const root = path.join(dir, "plex-mcp-exports-86400-bbbbbb");
    const session = path.join(root, "session-b");
    const part = path.join(session, "a.json.part");
    await real.mkdir(session, { recursive: true });
    await real.writeFile(part, "[");
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    await real.utimes(part, tenMinutesAgo, tenMinutesAgo);
    const hold = holdFirst(vi.mocked(fs.rm), real.rm as never, (target) => target === part);

    const first = sweepExpiredExports({ dir, maxAgeMs: 7 * DAY_MS });
    await hold.held;
    const stop = startExportHeartbeat(part, 5);
    try {
      await vi.waitFor(async () => expect((await real.stat(part)).mtimeMs).toBeGreaterThan(Date.now() - 60_000));
      hold.release();
      await first;
      await new Promise((resolve) => setTimeout(resolve, 30));
    } finally {
      stop();
    }

    expect(hold.wasHeld()).toBe(true);
    expect(await real.stat(part).catch(() => null)).toBeNull();
    expect(logged).not.toHaveBeenCalled();
  });

  // Control for the tests above: without a hold, the same setup is swept as expected.
  it("sweeps the same files when nothing is held (control)", async () => {
    const { file, root } = await makeExpired();
    await sweep();

    expect(await real.stat(file).catch(() => null)).toBeNull();
    expect(await real.stat(root).catch(() => null)).toBeNull();
    expect(logged).not.toHaveBeenCalled();
  });
});
