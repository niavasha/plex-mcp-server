# Plex MCP Server

A **Model Context Protocol (MCP)** server that provides AI assistants with comprehensive access to your Plex Media Server, Sonarr, Radarr, and Trakt.tv — all from a single unified server.

<a href="https://glama.ai/mcp/servers/@niavasha/plex-mcp-server">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@niavasha/plex-mcp-server/badge" alt="Plex Server MCP server" />
</a>

[![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-43853D?style=flat&logo=node.js&logoColor=white)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Compatible-blue)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## What is this?

This MCP server transforms your Plex Media Server into an AI-queryable database. Ask your AI assistant questions like:

- *"What movies have I watched recently?"*
- *"Show me my viewing statistics for the past month"*
- *"What's the most popular content on my server?"*
- *"Find action movies in my library"*
- *"What's on my continue watching list?"*
- *"Add that new show to Sonarr"*
- *"What's in my download queue?"*
- *"Sync my watch history to Trakt"*
- *"Recommend me some movies I haven't seen"*

## Features

**56 tools** out of the box (68 with write operations enabled):

- **Plex Library Management** — Browse libraries, search media, get detailed metadata, list playlists and watchlist
- **Tautulli-Style Analytics** — Viewing statistics, user activity, popular content, watch history
- **Personalized Recommendations** — AI-powered movie suggestions based on your watch history, genres, directors, and actors. Supports per-user profiles for multi-user Plex servers.
- **Sonarr/Radarr Integration** — Browse, search, add series/movies, view queues, trigger downloads
- **Trakt.tv Sync** — OAuth authentication, watch history sync, enhanced statistics, scrobbling. When configured, Trakt data enriches recommendations by catching movies watched outside Plex.
- **Write Operations** (opt-in) — Create/edit playlists, update metadata, manage watchlist, rate media, and mark media watched or unwatched

> **One server, all tools.** Trakt and Sonarr/Radarr credentials are optional — tools that need them return a helpful setup message if the key is missing. You don't need to configure everything upfront.

## Quick Start

### Prerequisites

- **Node.js** 20+
- **Plex Media Server** (any recent version)
- **Plex Token** ([How to get your token](#getting-your-plex-token))
- **MCP-compatible client** (Claude Desktop, etc.)

### Installation

```bash
# Clone the repository
git clone https://github.com/niavasha/plex-mcp-server.git
cd plex-mcp-server

# Install dependencies
npm install

# Build the project
npm run build
```

Or install directly from npm:
```bash
npx plex-mcp-server
```

### Run with Docker

Each release from the next one onwards is published to GitHub Container
Registry for `linux/amd64` and `linux/arm64`, tagged with its full version
(`X.Y.Z`), `X.Y`, `X` and `latest`.

The image starts the HTTP transport on port 3000, serving MCP at `/mcp`:

```bash
docker run -d --name plex-mcp \
  -e PLEX_URL=http://your-plex-host:32400 \
  -e PLEX_TOKEN=your_plex_token \
  -p 127.0.0.1:3000:3000 \
  ghcr.io/niavasha/plex-mcp-server:latest
```

The HTTP endpoint has no authentication of its own, and anyone who can reach
it can call tools that use your Plex token. Keep the port published on
`127.0.0.1` as above, or put the server behind something that authenticates.
Publishing it as `-p 3000:3000` opens it to every machine that can reach the
Docker host.

Outside Docker, `--transport http` listens on `127.0.0.1` only, so other
machines cannot connect. To accept connections from elsewhere, set `MCP_HOST`
(or pass `--host`) to the address to listen on: `0.0.0.0` for every IPv4
interface, or `::` for IPv6 as well. If both are given, `--host` wins. Give
an address rather than a name: `localhost` can resolve to the IPv6 address
`::1` alone, and then `127.0.0.1` is refused.
Whenever the server listens on an address other machines can reach, it prints
a warning at startup.

The Docker image sets `MCP_HOST=0.0.0.0` itself, because a published port
cannot reach a container's loopback address. It therefore prints that warning
on every start, including when the port is published on `127.0.0.1` only: the
server cannot see how its port was published. The image listens on IPv4 only;
on an IPv6-only network, run it with `-e MCP_HOST=::`.

Publishing the port on `127.0.0.1` limits who can connect through the Docker
host. It does not limit anything that shares a network with the container:

- Other containers on the same Docker or Compose network can connect to port
  3000 directly, whether or not the port is published.
- With `--network host`, Docker ignores `-p` and the server listens on the
  host's own interfaces. Run it with `-e MCP_HOST=127.0.0.1` to keep it local.
- A container that shares this one's network, such as a VPN sidecar, makes
  the server reachable by everything on that network.
- In Kubernetes, any pod can connect unless a network policy prevents it.

Give the server a network of its own, or put an authenticating proxy in
front, if any of those apply.

Set `MCP_PORT` to listen on a different port, and `MCP_PATH` to serve MCP
somewhere other than `/mcp` (for example `/plex/mcp` behind a reverse proxy).
Outside Docker, the `--port` and `--path` flags do the same. The health check
stays at `/health`.

Over HTTP, `export_library` keeps each export in a temporary directory for its
session and returns a resource link to it. Clients on a protocol version older
than 2025-06-18 would reject a result with a link in it, so they get none. They
read the export with the `resourceUri` from the result's text. A session's exports can take up to
`PLEX_EXPORT_MAX_BYTES` together (default 262144, which is 256 KiB). Each
session keeps up to `PLEX_EXPORT_MAX_FILES` published exports (default 64).
Publishing a new export evicts the oldest until both limits are met. An export
larger than the byte limit fails. A session runs one export at a time, and a second
one waits for the first. An export whose call the client cancels while it waits
does not run, and one cancelled while it is written is not published, so neither
removes the session's other exports. While an export is being written the session can
use up to twice the limit on disk. A client reads an export in a single response,
so the limit also caps the memory each read takes. An exported item takes
roughly 130 bytes for a movie or a track, 180 for a show and 270 for an
episode, depending on the length of its titles. The default therefore holds
about 2,000 movies or tracks, 1,400 shows or 950 episodes; raise it if your
libraries are larger. Exports are deleted when their session ends. After
`PLEX_EXPORT_MAX_AGE_SECONDS` (default 604800, which is 7 days; at most
2592000, which is 30 days) an export is no longer served, and its file is
deleted within the hour. That also covers exports left behind by a server that
was killed: the HTTP server removes them when it starts and then checks every
hour, each by the lifetime of the server that wrote it.

For an MCP client that launches the server itself over stdio, override the
command. `--no-healthcheck` turns off the image's HTTP health check, which a
stdio container never answers:

```bash
docker run -i --rm --no-healthcheck \
  -e PLEX_URL=http://your-plex-host:32400 \
  -e PLEX_TOKEN=your_plex_token \
  ghcr.io/niavasha/plex-mcp-server:latest --transport stdio
```

The optional Trakt, Sonarr and Radarr variables from
[Configuration](#configuration) are passed the same way, with `-e`.

To use Trakt from the container, also mount a host folder at `/data`, where the
server saves your Trakt sign-in (`/data/trakt.env`). Add
`-v /path/on/host/plex-mcp-trakt:/data` to either command above. Without it the
sign-in is lost whenever the container is removed, and with `--rm` that is every
time it stops. Make the folder owned by UID 1000 with mode 700
(`sudo chown 1000:1000 <folder> && chmod 700 <folder>`). Mount the folder, not a
single file, because the file is replaced by a rename. Over HTTP, sign-in is off
unless `TRAKT_ALLOW_HTTP_SIGN_IN=true`. See the
[Trakt setup guide](docs/trakt-setup-guide.md#http-mode-and-docker).

### Configuration

1. **Get your Plex token** (see [instructions below](#getting-your-plex-token))

2. **Configure your MCP client** (e.g., Claude Desktop):

```json
{
  "mcpServers": {
    "plex": {
      "command": "node",
      "args": ["/path/to/plex-mcp-server/build/plex-mcp-server.js"],
      "env": {
        "PLEX_URL": "http://localhost:32400",
        "PLEX_TOKEN": "your_plex_token_here",

        "SONARR_URL": "http://localhost:8989",
        "SONARR_API_KEY": "optional_sonarr_api_key",

        "RADARR_URL": "http://localhost:7878",
        "RADARR_API_KEY": "optional_radarr_api_key",

        "TRAKT_CLIENT_ID": "optional_trakt_client_id"
      }
    }
  }
}
```

> **Only `PLEX_TOKEN` is required.** All other credentials are optional — tools for unconfigured services return a clear error message explaining how to set them up, rather than crashing the server.

> **Timeouts:** a request to Plex gives up after `PLEX_API_TIMEOUT_SECONDS` (default 120). Library exports have their own per-page timeout, `PLEX_EXPORT_TIMEOUT_SECONDS` (default 60). Raise it if a large library's pages time out.

> **Sonarr/Radarr API keys** can be found at **Settings > General > API Key** in each app's web UI.

> **Trakt.tv setup** needs only the Client ID of a [Trakt API app](https://app.trakt.tv/settings/apps/api/new): no Client Secret and no redirect URI. Once the server is running, ask your AI assistant to "sign in to Trakt": it shows a short code and a link, you approve it on any device, and the server saves and renews the tokens itself (in `~/.config/plex-mcp-server/trakt.env`, or `TRAKT_TOKEN_FILE`). In HTTP mode, sign-in is off unless `TRAKT_ALLOW_HTTP_SIGN_IN=true`. See the [Trakt setup guide](docs/trakt-setup-guide.md) for details. `TRAKT_CLIENT_SECRET` and `TRAKT_REDIRECT_URI` are no longer used.

### Compact Responses (optional)

Tools answer with JSON by default. Setting `PLEX_OUTPUT_FORMAT=toon` switches
them to [TOON](https://toonformat.dev), which writes an array of records once as
a header and then as rows instead of repeating every field name on every record:

```
results[3]{ratingKey,title,year}:
  1001,Arrival,2016
  1002,Sicario,2015
  1003,Dune,2021
```

That is the same data your assistant would have received, in fewer characters.
The saving is largest on long, uniform lists such as `search_media`,
`get_library_items` and `radarr_get_movies`, and fewer characters usually means
fewer tokens, though the exact effect depends on the payload and on your
model's tokeniser. Each response is emitted as TOON only when it is shorter, in
characters, than the same data as compact (minified) JSON, and as the usual
JSON otherwise. Enabling this cannot make a response longer, in characters,
than it is today. The guarantee is over characters, not tokens.

```json
"env": {
  "PLEX_TOKEN": "your_plex_token_here",
  "PLEX_OUTPUT_FORMAT": "toon"
}
```

Leave the variable unset — the default — and responses are byte-for-byte the
JSON they have always been.

<details>
<summary><strong>Migrating from v1.0.x?</strong></summary>

In v1.0.x there were three separate server binaries (`build/index.js`, `build/plex-trakt-server.js`, `build/plex-arr-server.js`). In v1.1.0+ these are replaced by a single unified binary: `build/plex-mcp-server.js`.

The old binaries still work but emit a deprecation warning. Update your MCP config to point to `build/plex-mcp-server.js` and remove any duplicate server entries.

See the [migration guide](docs/migration-guide.md) for full details.
</details>

### Usage

Once configured, you can ask your AI assistant:

```
"What movies did I watch last week?"
"Show me my most popular TV shows this month"
"Give me viewing statistics for the past 30 days"
"Search for Night of the Living Dead in my library"
"What's on my continue watching list?"
"List all my Plex libraries"
"Add that new show to Sonarr"
"What's in my Radarr download queue?"
"Sync my Plex history to Trakt"
```

### Recommended Workflows

**Sync Plex watch history to Trakt:**
1. Set up Trakt credentials (see above)
2. Ask: *"Sign in to Trakt"* — open the link it gives you and enter the code
3. Ask: *"Do a dry run sync of my Plex history to Trakt"* — preview what would sync
4. Ask: *"Sync my Plex watch history to Trakt"* — run the actual sync

**Find and add new content:**
1. Ask: *"Search Sonarr for The Beverly Hillbillies"* — find the TVDB ID
2. Ask: *"Add The Beverly Hillbillies to Sonarr"* — it auto-detects quality profiles and root folders
3. Ask: *"What's in my Sonarr download queue?"* — monitor progress

**Get personalized recommendations:**
1. Ask: *"Recommend me some movies from my library"*
2. The engine analyzes your watch history — genres, directors, actors, ratings
3. Scores every unwatched movie and returns the top matches with reasons
4. For multi-user servers, specify the user: *"Recommend movies for Titus"*
5. If Trakt is configured, it automatically uses your Trakt history too — catching movies you watched outside Plex (other platforms, before tracking was set up)

**Cross-platform viewing analytics:**
1. Ask: *"Show me my Plex viewing stats for the last 30 days"*
2. Ask: *"What are my Trakt stats?"* — see lifetime stats (movies watched, hours, milestones)
3. Ask: *"What are my most popular movies this month?"*

## Available Functions

56 tools out of the box (68 with write operations enabled).

### Plex Tools (20 tools)

| Function | Description |
|----------|-------------|
| `get_libraries` | List all Plex libraries |
| `get_library_items` | List items in a library with pagination |
| `export_library` | Export a full library to JSON: written under `./exports` over stdio, kept for the session over HTTP and read with `resources/read` from the `resourceUri` in the result, which also carries a resource link for clients on protocol 2025-06-18 or later |
| `search_media` | Search media globally or within one library |
| `get_recently_added` | Recently added content; pass `type` and `libraryKey` to list e.g. new episodes (TV is otherwise grouped by season) |
| `get_on_deck` | Continue watching list |
| `get_media_details` | Detailed media info |
| `get_editable_fields` | Show editable fields, available tags and locked fields for an item |
| `get_playlists` | List all Plex playlists |
| `get_playlist_items` | List items in a playlist |
| `get_watchlist` | Get the current account Watchlist from Plex Discover |
| `get_recently_watched` | Recently watched content |
| `get_watch_history` | Detailed watch sessions |
| `get_fully_watched` | Fully watched movies/shows |
| `get_watch_stats` | Comprehensive viewing statistics |
| `get_user_stats` | User activity statistics |
| `get_library_stats` | Library usage metrics |
| `get_popular_content` | Most popular content analysis |
| `get_recommendations` | Personalized movie recommendations based on your watch history |
| `get_active_sessions` | Currently active Plex streams — who is watching what, player state, transcoding |

When a library cannot be read, `get_recently_watched`, `get_watch_history`,
`get_fully_watched`, and `get_popular_content` return the available rows with
`scanCapped: true`. If every queried library fails, the tool reports an error.

### Write Operations (12 tools, opt-in)

Set `PLEX_ENABLE_MUTATIVE_OPS=true` to enable these tools. They allow your AI assistant to make changes to your Plex server. **Use with care** — while we test these tools, there are no guarantees. Review changes your assistant proposes before confirming.

| Function | Description |
|----------|-------------|
| `update_metadata` | Update metadata fields and editable tags for a media item. A tag field is locked against refreshes while it holds tags; passing an empty list clears it and unlocks it |
| `update_metadata_from_json` | Apply a metadata JSON payload using best-effort field mapping |
| `create_playlist` | Create a new smart or static playlist |
| `add_to_playlist` | Add a media item to a playlist |
| `remove_from_playlist` | Remove an item from a playlist |
| `clear_playlist` | Preview and optionally clear all items from a playlist (`confirm=true`) |
| `delete_playlist` | Delete a playlist without deleting the underlying media |
| `add_to_watchlist` | Add a movie or show to the account Watchlist using a local `ratingKey`, a `plexGuid`, or a Discover `globalRatingKey` |
| `remove_from_watchlist` | Remove an account Watchlist item by its global Plex GUID or local rating key |
| `rate_media` | Set the user's rating for a media item from 0 to 10 |
| `mark_watched` | Mark a media item as watched |
| `mark_unwatched` | Mark a media item as unwatched |

### Sonarr Tools (13 tools)

| Function | Description |
|----------|-------------|
| `sonarr_get_series` | List series with optional title filter |
| `sonarr_search` | Search TheTVDB for new series |
| `sonarr_add_series` | Add series by TVDB ID, optionally with tags (created if missing) |
| `sonarr_get_missing` | Missing/wanted episodes |
| `sonarr_get_queue` | Download queue |
| `sonarr_get_calendar` | Upcoming episodes |
| `sonarr_get_profiles` | Quality profiles and root folders |
| `sonarr_trigger_search` | Trigger missing episode search |
| `sonarr_get_tags` | List tags with their IDs and labels |
| `sonarr_create_tag` | Create a tag |
| `sonarr_update_tag` | Rename a tag |
| `sonarr_delete_tag` | Delete a tag |
| `sonarr_delete_series` | Delete a series by ID; files on disk are kept unless `deleteFiles` is true; `addImportListExclusion` blocks list re-adds |

### Radarr Tools (13 tools)

| Function | Description |
|----------|-------------|
| `radarr_get_movies` | List movies with optional title filter |
| `radarr_search` | Search TMDB for new movies |
| `radarr_add_movie` | Add movie by TMDB ID, optionally with tags (created if missing) |
| `radarr_get_missing` | Missing/wanted movies |
| `radarr_get_queue` | Download queue |
| `radarr_get_calendar` | Upcoming movies |
| `radarr_get_profiles` | Quality profiles and root folders |
| `radarr_trigger_search` | Trigger missing movie search |
| `radarr_get_tags` | List tags with their IDs and labels |
| `radarr_create_tag` | Create a tag |
| `radarr_update_tag` | Rename a tag |
| `radarr_delete_tag` | Delete a tag |
| `radarr_delete_movie` | Delete a movie by ID; files on disk are kept unless `deleteFiles` is true; `addImportListExclusion` blocks list re-adds |

### Cross-Service Tools (1 tool)

| Function | Description |
|----------|-------------|
| `arr_get_status` | Check Sonarr/Radarr connection status |

### Trakt Tools (9 tools)

| Function | Description |
|----------|-------------|
| `trakt_authenticate` | Start Trakt.tv sign-in (returns a code and a link to approve) |
| `trakt_complete_auth` | Report whether the sign-in has been approved |
| `trakt_get_auth_status` | Check auth status |
| `trakt_sync_to_trakt` | Sync Plex history to Trakt |
| `trakt_sync_from_trakt` | Get Trakt data for comparison |
| `trakt_get_user_stats` | Enhanced stats from Trakt |
| `trakt_search` | Search Trakt database |
| `trakt_start_scrobbling` | Real-time scrobbling |
| `trakt_get_sync_status` | Check sync operation status |

## Getting Your Plex Token

Follow the official Plex instructions from [Finding an authentication token / X-Plex-Token](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/) to obtain your token:

1. **Sign in** to your Plex account in the [Plex Web App](https://app.plex.tv/).
2. **Browse to any media item** in your library (a movie, TV show episode, music track, etc.).
3. **Open Media Info**:
   - Click the `...` (More) menu on the item details page or poster card.
   - Select **Get Info**.
4. **View the XML**:
   - Click **View XML** at the bottom of the Media Info window.
5. **Copy the Token**:
   - In the new browser tab showing the XML, inspect the URL in the address bar.
   - Locate `X-Plex-Token=` in the URL parameters.
   - Copy the token string immediately following `X-Plex-Token=`.
6. Use this value for `PLEX_TOKEN` in your environment or MCP client configuration.

> **Note:** Plex describes a token found this way as valid only temporarily. If the server starts failing to authenticate, repeat these steps to get a fresh token.

## Project Structure

```
plex-mcp-server/
├── src/
│   ├── plex-mcp-server.ts    # Unified server entry point (44+ tools)
│   ├── index.ts               # Deprecated shim → plex-mcp-server
│   ├── plex-arr-server.ts     # Deprecated shim → plex-mcp-server
│   ├── plex-trakt-server.ts   # Deprecated shim → plex-mcp-server
│   ├── plex/                  # Shared Plex module
│   │   ├── client.ts          #   Plex API client
│   │   ├── tools.ts           #   Plex tool implementations
│   │   ├── tool-registry.ts   #   Map-based tool dispatch
│   │   ├── tool-schemas.ts    #   MCP tool schema definitions
│   │   ├── constants.ts       #   Configuration defaults
│   │   └── types.ts           #   TypeScript type definitions
│   ├── arr/                   # Sonarr/Radarr module
│   │   ├── client.ts          #   Base ArrClient + Sonarr/Radarr subclasses
│   │   ├── mcp-functions.ts   #   Tool implementations (27 tools)
│   │   ├── tool-registry.ts   #   Map-based tool dispatch
│   │   ├── tool-schemas.ts    #   MCP tool schema definitions
│   │   ├── constants.ts       #   Configuration defaults
│   │   └── types.ts           #   TypeScript type definitions
│   ├── trakt/                 # Trakt.tv module
│   │   ├── client.ts          #   Trakt API client + OAuth
│   │   ├── sync.ts            #   Plex-to-Trakt sync engine
│   │   ├── mapper.ts          #   Plex-to-Trakt data mapping
│   │   ├── mcp-functions.ts   #   Tool implementations (9 tools)
│   │   ├── tool-registry.ts   #   Map-based tool dispatch
│   │   └── tool-schemas.ts    #   MCP tool schema definitions
│   ├── shared/                # Shared utilities
│   │   └── utils.ts           #   truncate, sleep, chunkArray
│   └── __tests__/             # Test suite (94 tests)
├── build/                     # Compiled JavaScript output
├── docs/                      # Documentation
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── .env.example               # Environment variables template
└── README.md
```

## Development

### Scripts

```bash
# Development mode with auto-reload
npm run dev

# Build for production
npm run build

# Start production server
npm start

# Run tests
npm test
npm run test:watch
```

### Building from Source

```bash
git clone https://github.com/niavasha/plex-mcp-server.git
cd plex-mcp-server
npm install
npm run dev
```

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request. For major changes, please open an issue first to discuss what you would like to change.

Merged contributors are credited in [CONTRIBUTORS.md](CONTRIBUTORS.md). Please use [Conventional Commits](https://www.conventionalcommits.org/) — releases and the changelog are generated from them, see [docs/RELEASING.md](docs/RELEASING.md).

### Development Guidelines

1. **Fork the repository**
2. **Create a feature branch** (`git checkout -b feature/amazing-feature`)
3. **Commit your changes** (`git commit -m 'Add amazing feature'`)
4. **Push to the branch** (`git push origin feature/amazing-feature`)
5. **Open a Pull Request**

## Troubleshooting

### Common Issues

**Connection refused:**
- Verify your Plex server is running
- Check the `PLEX_URL` in your environment config
- Ensure the port (usually 32400) is correct

**Host unreachable (`EHOSTUNREACH` / connect errors) on macOS:**
- On macOS Sequoia, Sonoma, or later, connections to local IP addresses (like `10.0.0.10` or `192.168.1.50`) may be blocked by **Local Network Privacy** settings.
- **Workaround 1:** Try connecting using the local hostname (e.g., `plex.local` or your Plex server name) rather than the direct IP address. Alternatively, use a Plex `*.plex.direct` domain.
- **Workaround 2:** Go to **System Settings -> Privacy & Security -> Local Network** on your Mac and ensure that the MCP client (e.g., Claude Desktop, Terminal, or VS Code) is enabled and has permission to access the local network.

**Authentication errors:**
- Verify your Plex token is correct
- Check token permissions in Plex settings
- Ensure token hasn't expired

**Empty responses:**
- Some features require Plex Pass
- Check if your libraries are accessible
- Verify media has been scanned and is available

**Sonarr/Radarr connection issues:**
- Verify Sonarr/Radarr is running and accessible from the MCP server host
- Check that the API key is correct (Settings > General > API Key)
- Sonarr uses API v3 at `/api/v3/` — ensure your URL doesn't include a trailing path
- For large Radarr libraries (20k+ movies), the initial `radarr_get_movies` call may take up to 30 seconds

**Trakt authentication issues:**
- Ensure `TRAKT_CLIENT_ID` is set (the Client Secret is no longer needed)
- Use the `trakt_authenticate` tool, open the link and enter the code within its time limit
- Call `trakt_complete_auth` to confirm; if it reports `expired` or `failed`, start again
- "Trakt sign-in has expired": the saved tokens can no longer be renewed; sign in again

**MCP client issues:**
- Ensure the path is set to `build/plex-mcp-server.js` (the unified server)
- Check that Node.js is in your system PATH
- Verify environment variables are set in client config

### Getting Help

- [Open an issue](https://github.com/niavasha/plex-mcp-server/issues)
- Check existing [discussions](https://github.com/niavasha/plex-mcp-server/discussions)
- Review the [MCP documentation](https://modelcontextprotocol.io/)

## Requirements

- **Node.js** 20.0.0 or higher
- **Plex Media Server** (any recent version)
- **Network access** between MCP server and Plex server
- **Valid Plex token** with appropriate permissions

## Security Notes

- **Keep your Plex token secure** - never commit it to version control
- **Use environment variables** for sensitive configuration
- **Run on trusted networks** - the server communicates directly with Plex
- **Regular token rotation** - consider refreshing tokens periodically
- **Write operations** are disabled by default — enable only if you trust your AI assistant's judgment

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## Acknowledgments

- **[Everyone who has contributed code](CONTRIBUTORS.md)** — this project is not a solo effort
- [Anthropic](https://anthropic.com/) for the Model Context Protocol
- [Plex](https://www.plex.tv/) for the amazing media server
- [Tautulli](https://tautulli.com/) for analytics inspiration
- The open-source community for various libraries and tools

## Related Projects

- [Model Context Protocol](https://modelcontextprotocol.io/) - The standard this server implements
- [Claude Desktop](https://claude.ai/) - Popular MCP client
- [Tautulli](https://github.com/Tautulli/Tautulli) - Plex monitoring and analytics
- [PlexAPI](https://github.com/pkkid/python-plexapi) - Python Plex API library

---

**Built with love for the Plex and AI community**
