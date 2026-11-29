import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { ExportStore } from "../plex/export-store.js";
import { PlexTools } from "../plex/tools.js";
import type { PlexClient } from "../plex/client.js";

// Follow-up to the review of #251. An export over HTTP stops as soon as it has written more
// than the session may keep, instead of fetching and writing the whole library first. The
// existing test of the limit exports a single page, and publish() refuses an oversized file
// with the same error, so that test passes with the early stop removed. Only the pages that
// are never fetched tell the two apart.

describe("export_library over HTTP, once the export has outgrown the session's space", () => {
  const PAGE_SIZE = 10;
  const TOTAL = 50;
  let root: string;
  let store: ExportStore;
  let makeRequest: ReturnType<typeof vi.fn>;
  let tools: PlexTools;

  /** One page of a 50-movie library, each record about 100 bytes once exported. */
  const page = (start: number) => ({
    MediaContainer: {
      totalSize: TOTAL,
      Metadata: Array.from({ length: PAGE_SIZE }, (_, i) => ({
        ratingKey: String(start + i),
        title: `Movie ${start + i}`,
        year: 2001,
        type: "movie",
        guid: `plex://movie/${start + i}`,
      })),
    },
  });

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "export-early-stop-"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    makeRequest = vi.fn(async (_endpoint: string, params: Record<string, number>) => page(params["X-Plex-Container-Start"]));
  });

  afterEach(async () => {
    await store.dispose();
  });

  const exportWithLimit = (maxBytes: number) => {
    store = new ExportStore({ root, maxBytes });
    tools = new PlexTools(
      { makeRequest, getPlexTypeId: vi.fn(() => 1) } as unknown as PlexClient,
      { exportStore: store }
    );
    return tools.exportLibrary("1", "movie", undefined, PAGE_SIZE);
  };

  it("fetches no further page", async () => {
    // The first page alone, about 1 KB, is over the limit.
    const failed = exportWithLimit(500);

    await expect(failed).rejects.toMatchObject({ code: ErrorCode.InvalidRequest });
    await expect(failed).rejects.toThrow("The export is larger than the 500 bytes a session may keep");
    expect(makeRequest).toHaveBeenCalledTimes(1);
    expect(store.list()).toEqual([]);
    // The partly written file is removed.
    const sessionDirs = await readdir(root);
    expect(sessionDirs).toHaveLength(1);
    expect(await readdir(path.join(root, sessionDirs[0]))).toEqual([]);
  });

  it("stops at the page that crosses the limit, not before", async () => {
    // Two pages fit in 2500 bytes; the third does not.
    await expect(exportWithLimit(2500)).rejects.toThrow("The export is larger than the 2500 bytes a session may keep");
    expect(makeRequest).toHaveBeenCalledTimes(3);
  });

  // Control: an export that fits is fetched to its last page and published.
  it("fetches every page of an export that fits (control)", async () => {
    const response = await exportWithLimit(100_000);

    expect(makeRequest).toHaveBeenCalledTimes(TOTAL / PAGE_SIZE);
    expect(JSON.parse(response.content[0].text!)).toMatchObject({ exported: true, totalExported: TOTAL });
    expect(store.list()).toHaveLength(1);
  });
});
