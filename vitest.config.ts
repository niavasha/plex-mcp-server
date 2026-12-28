import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    environment: "node",
    // The server keeps renewed Trakt tokens in ~/.config/plex-mcp-server/trakt.env.
    // Point tests elsewhere so they never read or overwrite a real sign-in. The pid
    // keeps a file left by one run from leaking into the next (the file beats env tokens).
    env: { TRAKT_TOKEN_FILE: path.join(os.tmpdir(), `plex-mcp-test-trakt-${process.pid}`, "trakt.env") },
  },
});
