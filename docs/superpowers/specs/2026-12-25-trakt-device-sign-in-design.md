# Trakt sign-in without the client secret: design

**Status:** proposed, 2026-12-25. Needs the repo owner's approval before building.

## What this is and why it matters

This server (an MCP, or Model Context Protocol, server that lets AI assistants use Plex and Trakt) signs users in to Trakt (the film and TV tracking service) in a way Trakt is retiring. It sends the app's Client Secret, uses the "out-of-band" redirect address `urn:ietf:wg:oauth:2.0:oob`, and calls `api.trakt.tv` for sign-in. Trakt now marks the Client Secret as deprecated. Its app settings page warns that the out-of-band redirect is insecure. And all sign-in calls must move to `auth.trakt.tv` by 1 February 2027 (https://github.com/trakt/trakt-api/discussions/1031).

There is a second, separate problem. Trakt refresh tokens can be used only once, and the server keeps the renewed pair in memory only. After the first automatic refresh, the token pair in the user's configuration is spent, so the next restart fails with "Token refresh failed" and the user has to sign in again.

This change switches sign-in to Trakt's device-code flow. That flow needs only the public Client ID. The server will also save every new token pair to a small file of its own, so renewed tokens survive a restart.

## Goals

- Sign in with the Client ID alone. Never send or require `TRAKT_CLIENT_SECRET`.
- Send every sign-in call (device code, device token, refresh) to `https://auth.trakt.tv`.
- Keep tokens across restarts: write the newest pair to a token file after every sign-in and every refresh.
- Keep tokens out of tool output. Today `trakt_complete_auth` returns both tokens and a ready-made `.env` line, which puts them in the chat transcript.

## Non-goals

- PKCE (see Approaches).
- Signing out, that is revoking tokens.
- Changing any Trakt tool other than the three sign-in tools and the token handling in the Trakt client.

## Anti-goals (would count as failure even if it works)

- Any token printed to stdout, stderr or tool output.
- A token file other local users can read.
- Silently falling back to the Client Secret if the new flow fails.

## Constraints (checked on 2026-12-25)

- **Device-code sign-in works with no secret.** A live test approved a device code on `auth.trakt.tv` sending only `client_id`. Trakt's request schema marks `client_secret` optional and deprecated (`projects/api/src/contracts/oauth/schema/request/` in `trakt/trakt-api`).
- **Refresh works with no secret and no redirect.** The same test refreshed on `auth.trakt.tv/oauth/token` sending only `refresh_token`, `client_id` and `grant_type`.
- **A second sign-in doesn't end the first session.** The existing tokens still worked after the test's new sign-in.
- **The device-token reply codes**, from Trakt's API contract:
  - 400 with an empty body means "still waiting";
  - 400 with a JSON body is an OAuth error;
  - 404 means the device code is invalid;
  - 409 means the code was already used;
  - 410 means it expired;
  - 418 means the user denied access;
  - 429 means the server is polling too fast.
- **Access tokens last 7 days.** Refresh tokens are single-use: a successful refresh invalidates the one it used.
- **Tool calls time out.** The MCP SDK client (the library MCP apps use to call this server) gives up after 60 seconds by default (`DEFAULT_REQUEST_TIMEOUT_MSEC` in `@modelcontextprotocol/sdk`). A tool call therefore can't wait for the user to approve the code.
- **The server doesn't always see `.env`.** Users often pass settings through their MCP app's `env` block instead (README, Claude Desktop example), so the token file can't live in the working directory.

## Approaches considered

**Sign-in flow.**

- **Device code** (chosen). The server shows a short code and a link, and the user approves it on any device. It needs no redirect address and no secret. Trakt's authentication guide names it as the flow for command-line tools.
- **PKCE** (Proof Key for Code Exchange). Trakt recommends it for apps with a browser. It has to send the user back to an `https://` address the app owns, and Trakt's guide rules out localhost and the out-of-band address. This server runs locally and talks to its MCP app over standard input and output, so it has no such address and PKCE doesn't fit.
- **Keep the secret and the out-of-band flow.** This is deprecated, Trakt flags it as insecure, and it would still need the move to the new sign-in host.

**Where renewed tokens are kept.** The owner chose a separate env-style file.

- **A separate env-style file of the server's own** (chosen).
- **Rewriting the lines in `.env`.** This risks the Plex token and other settings in the same file, and it doesn't help users whose settings come from the MCP app's `env` block.
- **Memory only, as today.** The user signs in again after every restart once a refresh has happened.

## Design

1. **Token file.** It holds two lines in `.env` syntax, `TRAKT_ACCESS_TOKEN=…` and `TRAKT_REFRESH_TOKEN=…`. The default path is `~/.config/plex-mcp-server/trakt.env`; setting `TRAKT_TOKEN_FILE` overrides it.
   - The folder is created with mode 700 and the file with mode 600.
   - Every write goes to a temporary file in the same folder, which is then renamed over the old one, so a crash can't leave half a file.
   - At start-up, if the file holds both tokens, they win over `TRAKT_ACCESS_TOKEN` and `TRAKT_REFRESH_TOKEN` in the environment. Otherwise the environment values are used, and the first refresh creates the file.
2. **Separate sign-in host.** The client gets a second HTTP instance for `https://auth.trakt.tv`. That instance doesn't have the automatic "refresh on 401" handler, so a failed refresh can't trigger another refresh. API calls stay on `api.trakt.tv`.
3. **No secret.** Only `TRAKT_CLIENT_ID` is required. `TRAKT_CLIENT_SECRET` and `TRAKT_REDIRECT_URI` are ignored if set, with a one-line notice on stderr saying they're no longer used.
4. **`trakt_authenticate`.** It requests a device code and returns `verification_url`, `user_code` and `expires_in`, then starts checking for approval in the background.
   - It checks every `interval` seconds and adds a second to the gap after each 429 reply.
   - It stops when the code expires, on a 404, 409, 410 or 418 reply, or on a 400 reply with a body.
   - When the user approves, it saves the tokens to the token file and to memory.
   - Calling it again while a sign-in is pending cancels the earlier one.
5. **`trakt_complete_auth`.** It no longer takes a code; any `code` argument is ignored. It reports the sign-in state: waiting, approved (with the Trakt username), denied, expired or failed (with Trakt's error message). It never returns tokens.
6. **Refresh.** It sends `refresh_token`, `client_id` and `grant_type=refresh_token` to `auth.trakt.tv`.
   - Before refreshing, it re-reads the token file. If another server process has already refreshed, it uses the newer pair from the file instead of spending a refresh token again.
   - After a refresh, it writes the new pair to the file before using it.
   - If Trakt replies `invalid_grant`, the error tells the user to run `trakt_authenticate`. Tokens issued before Trakt's sign-in migration can't be refreshed at all.
7. **Documentation.** The README, `docs/trakt-setup-guide.md` and `.env.example` drop the secret and the redirect address, and describe device sign-in and the token file.

## Tests (written first, run red, then green)

**Device flow:**
- waiting, then approved, saves the tokens;
- a 400 reply with a body stops the checking;
- a 429 reply widens the gap;
- 410 and 418 stop with the right state;
- the checking stops at `expires_in`.

**Requests:**
- no sign-in request body contains `client_secret`;
- every sign-in request goes to `auth.trakt.tv`.

**Token file:**
- it is written with mode 600, by rename;
- it wins over the environment values;
- a refresh writes the rotated pair;
- a pair in the file that's newer than the one in memory is used instead of refreshing.

**Tool output:**
- no response from `trakt_authenticate`, `trakt_complete_auth` or `trakt_get_auth_status` contains either token.

## Left to the builder

- Internal structure: a small token-store module is expected.
- Exact message wording.
- How the background check is cancelled.

## Known risks and unknowns

- **Two server processes refreshing at the same moment** can still race: the re-read narrows the window, but there's no file lock. If it happens, the loser gets `invalid_grant` and must sign in again.
- **Pending sign-ins don't survive a restart.** If the server restarts mid-sign-in, the background check is lost and the user starts again.
- **Older MCP apps** may still call `trakt_complete_auth` with a `code`. It's ignored, and the reply explains the new flow.
