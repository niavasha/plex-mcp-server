import { beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { PlexClient } from "../plex/client.js";

vi.mock("axios", () => ({ default: vi.fn() }));

// Follow-up to the review of #249. The README says a request to Plex gives up after
// PLEX_API_TIMEOUT_SECONDS, but the plex.tv lookup of the server's users set no timeout,
// and axios's default is none at all: a plex.tv that stopped answering hung the tool call.

describe("the plex.tv lookup of the server's users", () => {
  const request = vi.mocked(axios);
  const client = new PlexClient({ baseUrl: "http://plex.local:32400", token: "owner-token", clientIdentifier: "plex-mcp-test" });

  beforeEach(() => {
    request.mockReset();
    request.mockResolvedValue({ data: "<MediaContainer/>" });
  });

  const withTimeoutEnv = async (value: string | undefined, run: () => Promise<unknown>) => {
    const previous = process.env.PLEX_API_TIMEOUT_SECONDS;
    try {
      if (value === undefined) delete process.env.PLEX_API_TIMEOUT_SECONDS;
      else process.env.PLEX_API_TIMEOUT_SECONDS = value;
      await run();
    } finally {
      if (previous === undefined) delete process.env.PLEX_API_TIMEOUT_SECONDS;
      else process.env.PLEX_API_TIMEOUT_SECONDS = previous;
    }
  };

  it("gives up after PLEX_API_TIMEOUT_SECONDS, 120 by default", async () => {
    await withTimeoutEnv(undefined, () => client.getAccountServerToken("machine-1", "42"));
    await withTimeoutEnv("30", () => client.getAccountServerToken("machine-1", "42"));

    expect(request.mock.calls.map((call) => call[1]?.timeout)).toEqual([120_000, 30_000]);
  });

  // Control: the timeout is added to the request, which is otherwise the one sent before.
  it("still asks plex.tv the same question (control)", async () => {
    await withTimeoutEnv(undefined, () => client.getAccountServerToken("machine-1", "42"));

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "https://plex.tv/api/servers/machine-1/shared_servers",
      expect.objectContaining({
        responseType: "text",
        headers: {
          "X-Plex-Token": "owner-token",
          "X-Plex-Client-Identifier": "plex-mcp-test",
          "X-Plex-Product": "plex-mcp-server",
        },
      })
    );
  });
});
