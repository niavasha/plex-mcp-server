import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Follow-up to the review of #251. reserve() picks the session's directory, then creates
// the export's file in it. If the session closed between the two, the file could not be
// created, and reserve() answered that by making the session a new directory before it
// noticed the session was gone. Nothing removed that directory until the process exited.
//
// The gap is a few microseconds wide, so these tests open it: `beforeCreate` runs after
// reserve() has its directory and before the store's own writeFile reaches the disk.
// Everything it does, and the write that follows, is real.

const gap: { beforeCreate?: () => Promise<void> } = {};

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      const run = gap.beforeCreate;
      gap.beforeCreate = undefined;
      if (run) await run();
      return real.writeFile(...args);
    },
  };
});

import { ExportStore } from "../plex/export-store.js";

describe("a session that closes while reserve() is creating an export's file", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "export-reserve-close-"));
  });

  afterEach(async () => {
    gap.beforeCreate = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it("fails the export and leaves no directory behind", async () => {
    const store = new ExportStore({ root });
    await store.reserve("a.json");
    gap.beforeCreate = () => store.dispose();

    await expect(store.reserve("b.json")).rejects.toThrow("The export store is closed: its session has ended");

    expect(await readdir(root)).toEqual([]);
  });

  it("leaves none behind either when another server's sweep had removed the directory first", async () => {
    const store = new ExportStore({ root });
    const sessionDir = path.dirname(await store.reserve("a.json"));
    gap.beforeCreate = async () => {
      await rm(sessionDir, { recursive: true, force: true });
      await store.dispose();
    };

    await expect(store.reserve("b.json")).rejects.toThrow("The export store is closed: its session has ended");

    expect(await readdir(root)).toEqual([]);
  });

  // Control: a live session whose directory disappears still gets a new one, once.
  it("still gives a live session a new directory when its own was removed (control)", async () => {
    const store = new ExportStore({ root });
    try {
      const sessionDir = path.dirname(await store.reserve("a.json"));
      gap.beforeCreate = () => rm(sessionDir, { recursive: true, force: true });

      const second = await store.reserve("b.json");

      expect(path.dirname(second)).not.toBe(sessionDir);
      expect(await readdir(root)).toEqual([path.basename(path.dirname(second))]);
      expect(await readdir(path.dirname(second))).toEqual(["b.json.part"]);
    } finally {
      await store.dispose();
    }
  });

  // Control: with nothing in the gap, reserve() uses the directory it has.
  it("still reserves in the session's directory when nothing happens in between (control)", async () => {
    const store = new ExportStore({ root });
    try {
      const first = await store.reserve("a.json");
      const second = await store.reserve("b.json");

      expect(path.dirname(second)).toBe(path.dirname(first));
      expect((await readdir(path.dirname(first))).sort()).toEqual(["a.json.part", "b.json.part"]);
    } finally {
      await store.dispose();
    }
  });
});
