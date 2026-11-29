import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import type { Server as HttpServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  DEFAULT_MCP_HOST,
  formatHostPort,
  isLoopbackHost,
  parseArgs,
  startServer,
} from "../shared/transport.js";

const buildServer = () => new Server({ name: "listen-test", version: "0" }, { capabilities: {} });

/** The parser rejects port 0, so find a free port the way an operator would pick one. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describe("HTTP listen address: configuration", () => {
  it("defaults to the loopback address", () => {
    expect(DEFAULT_MCP_HOST).toBe("127.0.0.1");
    expect(parseArgs(["--transport", "http"], {}).host).toBe("127.0.0.1");
  });

  it("takes the address from --host", () => {
    expect(parseArgs(["--transport", "http", "--host", "0.0.0.0"], {}).host).toBe("0.0.0.0");
  });

  it("takes the address from MCP_HOST when there is no --host", () => {
    expect(parseArgs(["--transport", "http"], { MCP_HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
  });

  // The Docker image sets MCP_HOST=0.0.0.0. Someone who passes --host 127.0.0.1 to
  // that image must get loopback, not every interface.
  it("lets --host win over MCP_HOST, so an image default cannot widen an explicit choice", () => {
    expect(parseArgs(["--host", "127.0.0.1"], { MCP_HOST: "0.0.0.0" }).host).toBe("127.0.0.1");
    expect(parseArgs(["--host", "192.0.2.1"], { MCP_HOST: "0.0.0.0" }).host).toBe("192.0.2.1");
  });

  it("ignores an empty or blank MCP_HOST instead of listening everywhere", () => {
    expect(parseArgs([], { MCP_HOST: "" }).host).toBe("127.0.0.1");
    expect(parseArgs([], { MCP_HOST: "   " }).host).toBe("127.0.0.1");
  });

  it("rejects --host followed by another flag instead of swallowing it", () => {
    expect(() => parseArgs(["--host", "--port", "4000"], {})).toThrow(/Invalid host: --port/);
    expect(() => parseArgs(["--host", "--transport", "http"], {})).toThrow(/Invalid host/);
  });

  it("keeps the default when --host is the last argument or blank", () => {
    expect(parseArgs(["--transport", "http", "--host"], {}).host).toBe("127.0.0.1");
    expect(parseArgs(["--host", "  "], {}).host).toBe("127.0.0.1");
  });

  it("leaves the port and path handling as it was (control)", () => {
    expect(parseArgs(["--port", "4000", "--path", "/plex/mcp"], {})).toMatchObject({
      transport: "stdio",
      port: 4000,
      mcpPath: "/plex/mcp",
    });
    expect(parseArgs(["--port", "4000"], { MCP_PORT: "5000" }).port).toBe(5000);
    expect(parseArgs(["--host", "0.0.0.0", "--port", "4000"], {})).toMatchObject({ host: "0.0.0.0", port: 4000 });
  });

  it("knows which addresses are loopback", () => {
    for (const host of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1", "localhost", "LOCALHOST"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ["0.0.0.0", "::", "192.168.1.20", "::ffff:192.168.1.20", "example.com", "1127.0.0.1"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });

  it("puts brackets round IPv6 addresses in the printed URL, and none round IPv4", () => {
    expect(formatHostPort("::1", 3000)).toBe("[::1]:3000");
    expect(formatHostPort("::", 3000)).toBe("[::]:3000");
    expect(formatHostPort("127.0.0.1", 3000)).toBe("127.0.0.1:3000");
  });
});

describe("HTTP listen address: the real listener", () => {
  const argv = process.argv;
  let httpServer: HttpServer | undefined;
  let blocker: NetServer | undefined;

  afterEach(async () => {
    process.argv = argv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const server of [httpServer, blocker]) {
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    httpServer = undefined;
    blocker = undefined;
  });

  function prepare(extraArgs: string[], env: Record<string, string>, port: number) {
    for (const name of ["MCP_PORT", "MCP_HOST", "MCP_PATH"]) vi.stubEnv(name, "");
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      logged.push(parts.join(" "));
    });
    process.argv = ["node", "server", "--transport", "http", "--port", String(port), ...extraArgs];
    return logged;
  }

  async function start(extraArgs: string[], env: Record<string, string> = {}) {
    const logged = prepare(extraArgs, env, await freePort());
    httpServer = await startServer(buildServer, "listen-test");
    if (!httpServer) throw new Error("startServer returned no HTTP server");
    return { address: httpServer.address() as AddressInfo, logged: logged.join("\n") };
  }

  it("listens on 127.0.0.1 only when nothing is configured", async () => {
    const { address, logged } = await start([]);

    expect(address.address).toBe("127.0.0.1");
    expect(logged).toContain(`http://127.0.0.1:${address.port}/mcp`);
    expect(logged).not.toMatch(/no authentication/i);
  });

  it("listens on every interface when asked to, reports that address and warns (control)", async () => {
    const { address, logged } = await start([], { MCP_HOST: "0.0.0.0" });

    expect(address.address).toBe("0.0.0.0");
    expect(logged).toContain(`http://0.0.0.0:${address.port}/mcp`);
    expect(logged).not.toContain("localhost");
    expect(logged).toMatch(/no authentication/i);
  });

  it("stays on loopback when --host asks for it although MCP_HOST says every interface", async () => {
    const { address, logged } = await start(["--host", "127.0.0.1"], { MCP_HOST: "0.0.0.0" });

    expect(address.address).toBe("127.0.0.1");
    expect(logged).not.toMatch(/no authentication/i);
  });

  it("reports the address it actually bound, not the name it was given", async () => {
    const { address, logged } = await start(["--host", "localhost"]);

    // "localhost" resolves to 127.0.0.1 or ::1 depending on the machine.
    expect(["127.0.0.1", "::1"]).toContain(address.address);
    expect(logged).toContain(`http://${formatHostPort(address.address, address.port)}/mcp`);
    expect(logged).not.toContain("http://localhost");
    expect(logged).not.toMatch(/no authentication/i);
  });

  it("rejects when the port is already taken, instead of crashing on an unhandled event", async () => {
    const port = await freePort();
    blocker = createNetServer();
    await new Promise<void>((resolve) => blocker!.listen(port, "127.0.0.1", () => resolve()));
    prepare([], {}, port);

    await expect(startServer(buildServer, "listen-test")).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  it("writes nothing to stdout, which is the protocol channel on stdio", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await start([], { MCP_HOST: "0.0.0.0" });
    const writes = write.mock.calls.length;
    write.mockRestore();

    expect(log).not.toHaveBeenCalled();
    expect(writes).toBe(0);
  });
});
