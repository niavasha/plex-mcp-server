import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXPORT_PART_STALE_MS, ExportStore, startExportHeartbeat } from "../plex/export-store.js";

// #258: several servers sweep the same temp directory in the same moment. These tests run
// the sweeper in separate Node processes, which really run at the same time, over a
// temp directory of their own (tmpdir() follows TMPDIR). The processes are started with
// tsx, as `npm run dev` does, so the tests do not need a build.
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CHILD = fileURLToPath(new URL("./helpers/sweep-child.ts", import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;

interface Sweeper {
  /** Resolves when the process has loaded and waits for the start. */
  ready: Promise<void>;
  go(): void;
  stop(): void;
  /** Resolves when the process has exited. */
  exited: Promise<{ code: number | null; stderr: string }>;
}

function startSweeper(scratch: string, env: Record<string, string> = {}): Sweeper {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ["--import", "tsx", CHILD], {
    cwd: REPO,
    env: { ...process.env, TMPDIR: scratch, ...env },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk) => String(chunk).includes("ready") && resolve());
    child.once("error", reject);
    child.once("exit", () => reject(new Error(`a sweeper exited before it was ready:\n${stderr}`)));
  });
  ready.catch(() => undefined);
  const exited = new Promise<{ code: number | null; stderr: string }>((resolve) =>
    child.once("exit", (code) => resolve({ code, stderr }))
  );
  return {
    ready,
    go: () => child.stdin.write("go\n"),
    stop: () => child.stdin.write("stop\n"),
    exited,
  };
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false
  );

describe.skipIf(process.platform === "win32")("sweepers in separate processes", () => {
  let scratch: string;
  let savedTmpdir: string | undefined;

  beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "export-sweeper-processes-"));
    savedTmpdir = process.env.TMPDIR;
  });

  afterEach(async () => {
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
    await rm(scratch, { recursive: true, force: true });
  });

  async function writeAged(file: string, ageMs: number) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "[]");
    const when = new Date(Date.now() - ageMs);
    await utimes(file, when, when);
  }

  it("delete the same expired files and directories between them, and keep the rest", async () => {
    const expired: string[] = [];
    const kept: string[] = [];
    for (let root = 0; root < 3; root++) {
      for (let session = 0; session < 4; session++) {
        const sessionDir = path.join(scratch, `plex-mcp-exports-86400-r${root}aaaa`, `session-${session}`);
        for (let file = 0; file < 40; file++) {
          const old = path.join(sessionDir, `old-${file}.json`);
          await writeAged(old, 2 * DAY_MS);
          expired.push(old);
        }
        const fresh = path.join(sessionDir, "fresh.json");
        await writeAged(fresh, 0);
        kept.push(fresh);
        // An old part file that nothing touches is a dead server's.
        const orphan = path.join(sessionDir, "orphan.json.part");
        await writeAged(orphan, 10 * 60 * 1000);
        expired.push(orphan);
      }
    }

    const sweepers = Array.from({ length: 8 }, () => startSweeper(scratch));
    await Promise.all(sweepers.map((sweeper) => sweeper.ready));
    sweepers.forEach((sweeper) => sweeper.go());
    const results = await Promise.all(sweepers.map((sweeper) => sweeper.exited));

    expect(results.map((result) => result.code)).toEqual(Array(8).fill(0));
    // Anything a sweeper logged as an error went to stderr.
    expect(results.map((result) => result.stderr)).toEqual(Array(8).fill(""));
    for (const file of expired) expect(await exists(file), file).toBe(false);
    for (const file of kept) expect(await exists(file), file).toBe(true);
  }, 60_000);

  it("keep each server's exports by that server's lifetime, whichever lifetime the sweeper has", async () => {
    const long = path.join(scratch, "plex-mcp-exports-604800-aaaaaa", "session-a", "long.json");
    const short = path.join(scratch, "plex-mcp-exports-60-bbbbbb", "session-a", "short.json");
    await writeAged(long, 2 * 60 * 1000);
    await writeAged(short, 2 * 60 * 1000);

    const lifetimes = ["60", "604800", "60", "1"];
    const sweepers = lifetimes.map((seconds) => startSweeper(scratch, { PLEX_EXPORT_MAX_AGE_SECONDS: seconds }));
    await Promise.all(sweepers.map((sweeper) => sweeper.ready));
    sweepers.forEach((sweeper) => sweeper.go());
    const results = await Promise.all(sweepers.map((sweeper) => sweeper.exited));

    expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0]);
    expect(results.map((result) => result.stderr)).toEqual(["", "", "", ""]);
    expect(await exists(long)).toBe(true);
    expect(await exists(short)).toBe(false);
  }, 60_000);

  // The sweepers' clocks run EXPORT_PART_STALE_MS minus a margin ahead, so a .part file is
  // stale to them unless something touched it within the last margin. Each export's file
  // starts just inside the margin and would be stale after 100 ms, so only the heartbeat
  // keeps it. A file nothing touches is swept, which shows that the sweepers are working.
  describe("while a real export runs", () => {
    const MARGIN_MS = 800;
    const ROUNDS = 50;

    it(`never delete the file it is still writing, in each of ${ROUNDS} exports`, async () => {
      process.env.TMPDIR = scratch;
      const store = new ExportStore();
      const sweepers = Array.from({ length: 4 }, () =>
        startSweeper(scratch, {
          SWEEP_LOOP: "1",
          SWEEP_CLOCK_SHIFT_MS: String(EXPORT_PART_STALE_MS - MARGIN_MS),
        })
      );
      try {
        await Promise.all(sweepers.map((sweeper) => sweeper.ready));
        sweepers.forEach((sweeper) => sweeper.go());

        // Control: a file that nothing touches is deleted by the looping sweepers.
        const first = await store.reserve("control.json");
        const idle = new Date(Date.now() - 10 * MARGIN_MS);
        await utimes(first, idle, idle);
        await expect.poll(() => exists(first), { timeout: 20_000, interval: 50 }).toBe(false);

        const published: string[] = [];
        for (let round = 0; round < ROUNDS; round++) {
          const name = `export-${round}.json`;
          const reserved = await store.reserve(name);
          await writeFile(reserved, `[${round}]`);
          const almostStale = new Date(Date.now() - (MARGIN_MS - 100));
          await utimes(reserved, almostStale, almostStale);
          const stopHeartbeat = startExportHeartbeat(reserved, 10);
          try {
            // Longer than the 100 ms the file has left, and long enough for every sweeper to look at it many times.
            await new Promise((resolve) => setTimeout(resolve, 250));
            expect(await exists(reserved), `round ${round}: ${reserved}`).toBe(true);
          } finally {
            stopHeartbeat();
          }
          const file = await store.publish(name);
          expect(await store.read(file.uri)).toBe(`[${round}]`);
          published.push(file.uri);
        }
        expect(store.list().map((file) => file.uri).sort()).toEqual([...published].sort());
        const [sessionDir] = (await readdir(scratch, { recursive: true })).filter((name) => /session-[^/]+$/.test(name));
        expect(await readdir(path.join(scratch, sessionDir))).not.toContainEqual(expect.stringMatching(/\.part$/));

        sweepers.forEach((sweeper) => sweeper.stop());
        const results = await Promise.all(sweepers.map((sweeper) => sweeper.exited));
        expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0]);
        expect(results.map((result) => result.stderr)).toEqual(["", "", "", ""]);
      } finally {
        sweepers.forEach((sweeper) => sweeper.stop());
        await store.dispose();
      }
    }, 120_000);
  });
});
