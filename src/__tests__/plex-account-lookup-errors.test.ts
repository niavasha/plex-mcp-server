import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import axios from "axios";
import { PlexTools } from "../plex/tools.js";
import { PlexClient } from "../plex/client.js";

// Follow-up to the review of #249. Looking up another account's token on plex.tv can fail
// for reasons that have nothing to do with whose token PLEX_TOKEN is. Every failure used to
// be reported as "a non-owner PLEX_TOKEN cannot specify userId", which sent an owner whose
// lookup hit a plex.tv outage looking for a token problem that was not there.
//
// The errors here are axios's own: a local server answers with each status, and the
// connection failure is a real refused connection.

const NON_OWNER = /non-owner PLEX_TOKEN cannot specify userId/;

describe("a failed plex.tv lookup of the server's users", () => {
  let server: HttpServer;
  let baseUrl: string;
  let closedPortUrl: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(Number(req.url?.slice(1)), { "Content-Type": "text/plain" });
      res.end("");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // A port nothing listens on: taken, then released.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    closedPortUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Tools whose plex.tv lookup is a real axios request to `url`. */
  const toolsLookingUpAt = (url: () => string) =>
    new PlexTools({
      makeRequest: vi.fn(async (path: string) => {
        if (path === "/identity") return { MediaContainer: { machineIdentifier: "machine-1" } };
        throw new Error(`unexpected ${path}`);
      }),
      getLibraryMoviesWithMeta: vi.fn(async () => []),
      getAccountServerToken: vi.fn(async () => (await axios(url(), { responseType: "text" })).data),
      withToken: vi.fn(),
    } as unknown as PlexClient);

  const failure = async (url: () => string): Promise<string> => {
    const error = await toolsLookingUpAt(url)
      .getRecommendations("1", 10, "42")
      .then(
        () => undefined,
        (reason: Error) => reason
      );
    expect(error).toBeInstanceOf(Error);
    return error!.message;
  };

  it.each([[503], [429], [500]])("reports HTTP %i as a failed lookup, not as a non-owner token", async (status) => {
    const message = await failure(() => `${baseUrl}/${status}`);

    expect(message).not.toMatch(NON_OWNER);
    expect(message).toBe(
      `Cannot read account 42's watch state: the plex.tv lookup of this server's users failed: Request failed with status code ${status}`
    );
  });

  it("reports a connection that could not be made as a failed lookup, not as a non-owner token", async () => {
    const message = await failure(() => closedPortUrl);

    expect(message).not.toMatch(NON_OWNER);
    expect(message).toMatch(/^Cannot read account 42's watch state: the plex\.tv lookup of this server's users failed: /);
  });

  // Controls: plex.tv refusing the token is still explained as before.
  it.each([[401], [403]])("still explains HTTP %i as a token that is not the owner's (control)", async (status) => {
    const message = await failure(() => `${baseUrl}/${status}`);

    expect(message).toMatch(NON_OWNER);
    expect(message).toMatch(new RegExp(`omit it to use PLEX_TOKEN's own account: Request failed with status code ${status}$`));
  });
});
