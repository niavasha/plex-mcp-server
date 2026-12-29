import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { RadarrClient, SonarrClient } from "../arr/client.js";

// The delete tools depend on two details that only the real HTTP layer shows: the query
// parameter names Sonarr and Radarr expect, and a 404 from the by-ID lookup resolving to
// null instead of becoming the client's generic "Endpoint not found" error. A local server
// stands in for the services, so the real axios client and its error handling run.

describe("Sonarr and Radarr clients, delete and by-ID lookup", () => {
  let server: HttpServer;
  let baseUrl: string;
  let requests: { method: string; path: string; query: URLSearchParams }[];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      requests.push({ method: req.method ?? "", path: url.pathname, query: url.searchParams });
      const id = url.pathname.split("/").pop();
      const status = id === "404" ? 404 : id === "500" ? 500 : 200;
      const body = status === 200 ? { id: Number(id), title: "Title A" } : { message: "boom" };
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.method === "DELETE" ? {} : body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    requests = [];
  });

  const config = () => ({ baseUrl, apiKey: "test-key" });

  describe("delete", () => {
    it("sends Sonarr's parameter names", async () => {
      await new SonarrClient(config()).deleteSeries(4, true, false);

      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe("DELETE");
      expect(requests[0].path).toBe("/api/v3/series/4");
      expect(Object.fromEntries(requests[0].query)).toEqual({
        deleteFiles: "true",
        addImportListExclusion: "false",
      });
    });

    it("sends Radarr's parameter names, which differ from Sonarr's", async () => {
      await new RadarrClient(config()).deleteMovie(4, false, true);

      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe("DELETE");
      expect(requests[0].path).toBe("/api/v3/movie/4");
      expect(Object.fromEntries(requests[0].query)).toEqual({
        deleteFiles: "false",
        addImportExclusion: "true",
      });
    });
  });

  describe.each([
    ["Sonarr", "series", () => new SonarrClient(config()), (c: SonarrClient | RadarrClient, id: number) => (c as SonarrClient).getSeriesById(id)],
    ["Radarr", "movie", () => new RadarrClient(config()), (c: SonarrClient | RadarrClient, id: number) => (c as RadarrClient).getMovieById(id)],
  ] as const)("%s by-ID lookup", (service, path, makeClient, lookup) => {
    it("returns the item", async () => {
      expect(await lookup(makeClient(), 4)).toEqual({ id: 4, title: "Title A" });
      expect(requests[0].path).toBe(`/api/v3/${path}/4`);
    });

    it("resolves to null for an unknown ID", async () => {
      expect(await lookup(makeClient(), 404)).toBeNull();
    });

    it("still fails for a server error", async () => {
      await expect(lookup(makeClient(), 500)).rejects.toThrow(`${service}: 500 boom`);
    });
  });
});
