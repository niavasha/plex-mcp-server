#!/usr/bin/env node

// DEPRECATED: Use plex-mcp-server instead (unified server with all tools).
// This shim exists for backward compatibility and will be removed in v2.0.0.

console.error(
  "[plex-mcp-server] The 'plex-trakt-server' binary is deprecated. " +
  "Use 'plex-mcp-server' instead — it includes all Plex, Trakt, and Sonarr/Radarr tools. " +
  "See https://github.com/niavasha/plex-mcp-server#migration for details."
);

// The unified server starts itself when its module loads. Calling main() here as well
// started a second server in the same process.
import "./plex-mcp-server.js";
