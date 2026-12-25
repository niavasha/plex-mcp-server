/**
 * Trakt Tool Registry — eliminates switch statement for Trakt tool dispatch.
 * Reuses ToolRegistry class from plex/tool-registry.ts.
 */

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ToolRegistry } from "../plex/tool-registry.js";
import { TraktMCPFunctions } from "./mcp-functions.js";
import { formatToolPayload } from "../shared/output-format.js";
import type { TransportMode } from "../shared/transport.js";

type ToolHandler = Parameters<ToolRegistry["register"]>[1];

/**
 * HTTP mode has no client authentication, so anyone who can reach it could sign
 * the server into their own Trakt account, and the token file would keep that
 * for every session. Sign-in over HTTP is therefore opt-in.
 */
function guardHttpSignIn(transport: TransportMode, handler: ToolHandler): ToolHandler {
  return async (args, signal) => {
    if (transport === "http" && process.env.TRAKT_ALLOW_HTTP_SIGN_IN !== "true") {
      throw new McpError(
        ErrorCode.InvalidRequest,
        "Trakt sign-in over HTTP is disabled. Enable with TRAKT_ALLOW_HTTP_SIGN_IN=true"
      );
    }
    return handler(args, signal);
  };
}

export function createTraktToolRegistry(
  traktFunctions: TraktMCPFunctions,
  opts: { transport?: TransportMode } = {}
): ToolRegistry {
  const registry = new ToolRegistry();
  const transport = opts.transport ?? "stdio";

  registry.register(
    "trakt_authenticate",
    guardHttpSignIn(transport, () => traktFunctions.traktAuthenticate().then(wrapResponse))
  );

  registry.register(
    "trakt_complete_auth",
    guardHttpSignIn(transport, () => traktFunctions.traktCompleteAuth().then(wrapResponse))
  );

  registry.register("trakt_get_auth_status", () =>
    traktFunctions.traktGetAuthStatus().then(wrapResponse)
  );

  registry.register("trakt_sync_to_trakt", (args) =>
    traktFunctions.traktSyncToTrakt({
      dryRun: args.dryRun as boolean | undefined,
      batchSize: args.batchSize as number | undefined,
      includeProgress: args.includeProgress as boolean | undefined,
    }).then(wrapResponse)
  );

  registry.register("trakt_sync_from_trakt", () =>
    traktFunctions.traktSyncFromTrakt().then(wrapResponse)
  );

  registry.register("trakt_get_user_stats", (args) =>
    traktFunctions.traktGetUserStats(args.userId as number | undefined).then(wrapResponse)
  );

  registry.register("trakt_start_scrobbling", (args) =>
    traktFunctions.traktStartScrobbling({
      ratingKey: args.ratingKey as string,
      title: args.title as string,
      type: args.type as "movie" | "episode",
      progress: args.progress as number,
      duration: args.duration as number | undefined,
    }).then(wrapResponse)
  );

  registry.register("trakt_get_sync_status", () =>
    traktFunctions.traktGetSyncStatus().then(wrapResponse)
  );

  registry.register("trakt_search", (args) =>
    traktFunctions.traktSearch(
      args.query as string,
      args.type as "movie" | "show" | undefined,
      args.year as number | undefined,
      args.limit as number | undefined,
    ).then(wrapResponse)
  );

  return registry;
}

function wrapResponse(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: formatToolPayload(data) }] };
}
