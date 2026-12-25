# Trakt.tv Integration Setup Guide

> **Note (v1.1.0+):** Trakt tools are now included in the unified `plex-mcp-server` binary. The separate `plex-trakt-server` binary is deprecated. See the [migration guide](./migration-guide.md).

This guide walks you through setting up Trakt.tv integration with your Plex MCP Server, enabling advanced analytics, cross-platform sync, and enhanced recommendations.

## Prerequisites

1. **Plex Media Server** - Working Plex MCP Server
2. **Trakt.tv Account** - Free account at [trakt.tv](https://trakt.tv)
3. **Node.js 20+** - Required for running the server

## Step 1: Create a Trakt API app

1. **Sign in to Trakt** and [create a new API app](https://app.trakt.tv/settings/apps/api/new).
2. Give it a name, such as `Plex MCP Server`.
3. **Note the Client ID.** It is the only credential the server needs.

The server signs in with Trakt's device-code flow, so the app needs no redirect URI and the server never uses the Client Secret. Trakt has deprecated the Client Secret for apps like this one, and its app page warns that the old `urn:ietf:wg:oauth:2.0:oob` redirect is insecure.

## Step 2: Configure Environment Variables

1. **Copy the environment template:**
   ```bash
   cp .env.example .env
   ```

2. **Edit your `.env` file** with your Trakt Client ID:
   ```bash
   # Plex configuration (existing)
   PLEX_URL=http://localhost:32400
   PLEX_TOKEN=your_plex_token

   # Trakt configuration
   TRAKT_CLIENT_ID=your_trakt_client_id_here
   ```

Upgrading from an older version? `TRAKT_CLIENT_SECRET` and `TRAKT_REDIRECT_URI` are no longer used; the server says so once (on stderr, the first time a Trakt tool runs), and you can delete them.

## Step 3: Start the Server

Trakt tools are included in the unified server:

```bash
# Development mode
npm run dev

# Production mode
npm run build
npm start
```

## Step 4: Sign in to Trakt

Ask your AI assistant to "sign in to Trakt", or call the tools yourself.

### 4.1 Start the sign-in

`trakt_authenticate` takes no arguments and returns a short code and a link:

```json
{
  "success": true,
  "verificationUrl": "https://auth.trakt.tv/activate",
  "userCode": "ABCD1234",
  "expiresInSeconds": 600,
  "message": "Open https://auth.trakt.tv/activate, enter the code ABCD1234 and approve the app, then call trakt_complete_auth."
}
```

Open the link on any device (your phone is fine), enter the code and approve the app. The code expires after the number of seconds shown, usually 10 minutes. The server checks for your approval in the background, so the tool call returns at once.

### 4.2 Finish the sign-in

Call `trakt_complete_auth`. It takes no arguments (an old `code` argument is accepted and ignored) and reports one of:

- `pending`: not approved yet; call it again in a few seconds.
- `approved`: signed in, with your Trakt username.
- `denied`, `expired` or `failed`: start again with `trakt_authenticate`.

Neither tool ever returns your tokens. The server saves them itself (see [Where the tokens are kept](#where-the-tokens-are-kept)) and renews them automatically, so there is nothing to copy into your configuration.

### 4.3 Verify Authentication

Check that authentication worked:

```json
{
  "function": "trakt_get_auth_status",
  "arguments": {}
}
```

## Step 5: Sync Your Data

### 5.1 Dry Run Sync (Recommended First)

Test the sync without making changes:

```json
{
  "function": "trakt_sync_to_trakt",
  "arguments": {
    "dryRun": true,
    "batchSize": 25
  }
}
```

### 5.2 Full Sync to Trakt

Sync your Plex watch history to Trakt:

```json
{
  "function": "trakt_sync_to_trakt",
  "arguments": {
    "dryRun": false,
    "batchSize": 50,
    "includeProgress": false
  }
}
```

### 5.3 Compare with Trakt Data

See what's already on Trakt:

```json
{
  "function": "trakt_sync_from_trakt",
  "arguments": {}
}
```

## Available Functions

Once authenticated, you have access to these Trakt functions:

### Authentication & Setup
- `trakt_authenticate()` - Start a sign-in: returns a code and a link to approve it
- `trakt_complete_auth()` - Report whether the sign-in has been approved
- `trakt_get_auth_status()` - Check auth status

### Sync Operations  
- `trakt_sync_to_trakt(options)` - Push Plex history to Trakt
- `trakt_sync_from_trakt()` - Get Trakt history for comparison
- `trakt_get_sync_status()` - Check sync progress

### Enhanced Analytics
- `trakt_get_user_stats()` - Advanced statistics from Trakt
- `trakt_search(query, type?, year?)` - Search Trakt database

### Real-time Features
- `trakt_start_scrobbling(session)` - Enable auto-scrobbling (requires webhook setup)

## Configuration Options

### Environment Variables

| Variable | Description | Required | Default |
|----------|-------------|----------|---------|
| `TRAKT_CLIENT_ID` | Client ID of your Trakt API app | Yes | - |
| `TRAKT_TOKEN_FILE` | Where the server saves your Trakt tokens | No | `~/.config/plex-mcp-server/trakt.env` |
| `TRAKT_ACCESS_TOKEN` | Starting access token, used only until the token file exists | No | - |
| `TRAKT_REFRESH_TOKEN` | Starting refresh token, used only until the token file exists | No | - |
| `TRAKT_ALLOW_HTTP_SIGN_IN` | Allow `trakt_authenticate` and `trakt_complete_auth` in HTTP mode (`true` to allow) | No | off |
| `TRAKT_BASE_URL` | Custom API base URL | No | `https://api.trakt.tv` |
| `TRAKT_CLIENT_SECRET`, `TRAKT_REDIRECT_URI` | No longer used; safe to delete | No | - |

### Where the tokens are kept

After a sign-in, and after every automatic renewal, the server writes the newest tokens to its token file: `~/.config/plex-mcp-server/trakt.env` unless `TRAKT_TOKEN_FILE` says otherwise. The folder is created readable only by you (mode 700) and the file is mode 600. Trakt refresh tokens work only once, so this file is what lets a sign-in survive a restart; if it exists, it wins over `TRAKT_ACCESS_TOKEN` and `TRAKT_REFRESH_TOKEN`.

To sign out on this machine: stop the server first (a running server keeps the tokens in memory and writes the file again at its next renewal), delete the file, remove any `TRAKT_ACCESS_TOKEN` and `TRAKT_REFRESH_TOKEN` from your settings, and revoke the app under your Trakt account's connected apps.

The server checks the file before trusting it. It ignores, with a warning on stderr, a token file that is a symlink or not a regular file, is incomplete, is owned by another user, or can be changed by other users: any of those could hold tokens planted by someone else. It warns, but still uses the file, if other users can read it (run `chmod 600` on it).

### HTTP mode and Docker

In HTTP mode the server has no client authentication, so anyone who can reach it could sign it into their own Trakt account. The two sign-in tools are therefore refused over HTTP unless you set `TRAKT_ALLOW_HTTP_SIGN_IN=true`. Every other Trakt tool works as normal. Even with the flag on, a session cannot cancel a sign-in another session started while it is waiting for approval, and a session is never shown another session's sign-in as its own. Turn the flag on only for the sign-in itself, with the port reachable only from your machine.

The Docker image saves tokens to `/data/trakt.env`. Mount a host folder there so the sign-in survives the container (mount the folder, not a single file: the file is replaced by a rename). Make the folder owned by UID 1000, the container's user, with mode 700; a folder others can write to lets them plant a token file, which the server then refuses. For the first sign-in, run the container once with `-e TRAKT_ALLOW_HTTP_SIGN_IN=true` and the port published on `127.0.0.1`, sign in, then restart it without the flag. Signing in on the host instead, with `TRAKT_TOKEN_FILE` pointing into the folder, works only if your host user is UID 1000, because the container refuses a token file owned by another user.

### Sync Options

- **dryRun**: Preview sync without changes
- **batchSize**: Items per API request (25-100 recommended)
- **includeProgress**: Sync watch progress data
- **autoResolveConflicts**: Automatically handle data conflicts

## MCP Client Configuration

### Claude Desktop Example

Add to your Claude Desktop configuration:

```json
{
  "mcpServers": {
    "plex": {
      "command": "node",
      "args": ["/path/to/plex-mcp-server/build/plex-mcp-server.js"],
      "env": {
        "PLEX_URL": "http://localhost:32400",
        "PLEX_TOKEN": "your_plex_token",
        "TRAKT_CLIENT_ID": "your_trakt_client_id"
      }
    }
  }
}
```

## Troubleshooting

### Common Issues

**Sign-in failed or expired**
- Check that `TRAKT_CLIENT_ID` matches your Trakt API app
- Approve the code within its time limit (usually 10 minutes), then call `trakt_complete_auth`
- "Trakt sign-in has expired. Run trakt_authenticate": the saved tokens can no longer be renewed (tokens issued before Trakt's sign-in migration can't be); sign in again
- Over HTTP, "Trakt sign-in over HTTP is disabled": see [HTTP mode and Docker](#http-mode-and-docker)

**Sync Errors**
- Run with `dryRun: true` first to identify issues
- Check that your Plex media has proper IMDB/TMDB/TVDB IDs
- Verify Plex server is accessible and token is valid

**Rate Limiting**
- Trakt enforces rate limits per user
- Reduce `batchSize` if you see 429 errors
- The client automatically handles rate limiting with backoff

**Missing External IDs**
- Plex media needs IMDB, TMDB, or TVDB IDs for Trakt matching
- Use Plex agents that populate these fields (like TMDB agent)
- Some content may not sync if IDs are missing

### Debug Mode

Enable debug logging:

```bash
DEBUG=true npm run dev
```

### Support

- **GitHub Issues**: [Report bugs and issues](https://github.com/your-repo/issues)
- **Trakt API Docs**: [Official documentation](https://trakt.docs.apiary.io/)
- **MCP Documentation**: [Model Context Protocol](https://modelcontextprotocol.io/)

## Privacy & Security

- **Tokens are stored locally** in the token file, readable only by you, and are never returned by any tool
- **No data is sent to third parties** (only Plex ↔ Trakt)
- **Respect rate limits** to avoid service disruption
- **OAuth tokens can be revoked** at any time on Trakt.tv

## What's Next?

Once sync is working:
1. **Set up regular syncing** (manual for now, automated in future)
2. **Explore enhanced analytics** with `trakt_get_user_stats`
3. **Use Trakt data for recommendations** (future feature)
4. **Set up real-time scrobbling** (requires webhook setup)

---

*Last Updated: 2026-12-25*