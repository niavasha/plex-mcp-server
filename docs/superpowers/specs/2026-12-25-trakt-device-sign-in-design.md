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

## Changes made after review

Two plan critiques (security and concurrency) and a re-check changed the design in these ways before it was built.

**One owner for the tokens in each process.** Two Trakt calls already run at the same time (the sync and stats tools use `Promise.all`), and in HTTP mode each client session builds its own Trakt client. Before this change, both could refresh at once with the same single-use refresh token, and one would fail. Now a single token holder per token file serves the whole process. Only one refresh runs at a time, and callers that arrive during it share its result.

**A counter orders the token pairs.** Each saved pair carries `TRAKT_TOKEN_GENERATION=<n>`, one more than the pair it replaced. The first saved pair is generation 1, a file without the counter counts as 0, and tokens from the environment count as -1, so a file always beats them. A pair older than the one in memory is never adopted. For example, if the file couldn't be written after a refresh, the stale pair still on disk can't replace the good one in memory.

**Each request remembers which generation it was sent with.** If its 401 arrives after another request has already refreshed, it retries with the newer token instead of spending another refresh. A request is refreshed at most once, so a 401 that persists ends with an error instead of a loop. On `invalid_grant`, the holder re-reads the file once, in case another process has just saved a newer pair. It never writes the file on that path.

**Sign-in over HTTP is opt-in.** HTTP mode has no client authentication, so anyone who could reach it could sign the server into their own Trakt account, and the token file would keep that for every session. `trakt_authenticate` and `trakt_complete_auth` are therefore refused over HTTP unless `TRAKT_ALLOW_HTTP_SIGN_IN=true`. The sign-in code is shown only to the session that started it, and the token file's path is returned only over stdio.

**Errors can't carry tokens.** Axios errors hold the request configuration, including the Bearer header and the refresh-token body. Every failure from both HTTP clients is rethrown as a plain error with no configuration, request or response attached. A test inspects these errors for a sentinel token. Its control is a raw axios error, which does contain the sentinel, so the test can be seen to fail. `getConfig()` is an explicit list of three fields.

**The token file is checked before it is read.** A symlink at the path is refused (opened with `O_NOFOLLOW`). An incomplete or unreadable file is ignored and the environment tokens are used. A file that other users can read is used, with a warning. Each warning appears once, on stderr only. Warnings returned to callers never contain a path or a token.

**The device sign-in loop never rejects.** Network errors and server errors back off and keep trying until the code expires. A 200 reply that can't be read ends the sign-in as failed. A cancel aborts the request in flight and wakes a sleeping loop at once. A sign-in is saved against the generation that is current when Trakt approves it, so a refresh during the sign-in can't make the new pair look stale.

**Docker** saves tokens to `/data/trakt.env`. The image creates `/data` for UID 1000, and the docs say to mount a host folder there. A single-file mount won't work, because the file is replaced by a rename.

**Fixes from the final code and security review:**
- `get_recommendations` now uses Trakt whenever the server holds tokens. Before this fix it checked only the `TRAKT_ACCESS_TOKEN` variable, which a device sign-in never sets.
- One session can no longer cancel another session's sign-in while it waits for approval, and is never shown another session's approval as its own. Otherwise, with `TRAKT_ALLOW_HTTP_SIGN_IN` on, a stranger could swap in their own Trakt account.
- A token file owned by another user, or one that others can write, is refused. So is a generation above 10^12, which a crafted file could otherwise use to block every later save. A named pipe at the path no longer freezes the server.
- The device code reply is bounded: the poll interval is held between 1 and 60 seconds and the expiry at 30 minutes at most. The code must look like a code, and the link must be an https page on trakt.tv.
- Sign-in calls don't follow redirects, so a refresh token is never resent elsewhere.
- Trakt's error text is cleaned of control characters and cut to 200 characters before it reaches the AI client.
- Waits no longer keep a stdio server alive after its client has gone.
- A refresh token on its own is enough to start from.
- A rate-limited refresh says to try again rather than to sign in again.
- "Approved" no longer claims the tokens were saved when they weren't.

**No lock file is needed.** The question was whether Trakt cancels the whole session when a spent refresh token is reused. A probe answered it on 2026-12-25, run on a throwaway second Trakt session:
1. A first refresh succeeded.
2. Refreshing again with the now-spent token returned 400 `invalid_grant`.
3. The access token from step 1 still worked (200).
4. The refresh token from step 1 still refreshed (200).

So reuse is rejected, but nothing else is revoked. When two processes race, the loser's refresh fails with `invalid_grant`, and the single re-read of the token file picks up the winner's pair.

## Known risks and unknowns

- **Two server processes refreshing at the same moment** still race, since there's no file lock. The probe above shows that the race costs no session. If the loser re-reads the file before the winner has saved, it reports "expired" once, and its next call picks up the saved pair.
- **Pending sign-ins don't survive a restart.** If the server restarts mid-sign-in, the background check is lost and the user starts again.
- **Older MCP apps** may still call `trakt_complete_auth` with a `code`. It's ignored, and the reply explains the new flow.
