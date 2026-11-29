import { beforeEach, describe, expect, it, vi } from "vitest";

// The three deprecated binaries are shims over the unified server. The unified server's
// module starts the server when it is loaded, and each shim then started it a second time:
// over stdio two servers answered every request, and over HTTP the second could not take
// the port and the process exited with EADDRINUSE.

const startServer = vi.fn(async () => undefined);

vi.mock("../shared/transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/transport.js")>()),
  startServer,
}));

describe("starting the server", () => {
  beforeEach(() => {
    vi.resetModules();
    startServer.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  // Literal paths: the test runner cannot resolve an import built from a variable.
  const shims: Array<[string, () => Promise<unknown>]> = [
    ["index", () => import("../index.js")],
    ["plex-trakt-server", () => import("../plex-trakt-server.js")],
    ["plex-arr-server", () => import("../plex-arr-server.js")],
  ];

  it.each(shims)(
    "the deprecated %s binary starts it once, after its deprecation warning",
    async (_name, load) => {
      await load();
      await vi.waitFor(() => expect(startServer).toHaveBeenCalled());
      // Long enough for a second start, which came a tick after the first.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(startServer).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("deprecated"));
    }
  );

  // Control: the unified binary started it once before, and still does.
  it("the unified binary starts it once, with no warning (control)", async () => {
    await import("../plex-mcp-server.js");
    await vi.waitFor(() => expect(startServer).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(startServer).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
  });
});
