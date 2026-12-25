/**
 * A failed Trakt HTTP call, reduced to what callers need.
 *
 * Axios errors carry the request config, the request and the response, and
 * those hold the Bearer header and refresh-token bodies, so logging one (or
 * letting an MCP client inspect it) can leak tokens. This class deliberately
 * keeps no `cause`, `config`, `request` or `response`.
 */
export class TraktRequestError extends Error {
  readonly status?: number;
  readonly oauthError?: string;

  constructor(message: string, status?: number, oauthError?: string) {
    super(message);
    this.name = "TraktRequestError";
    if (status !== undefined) this.status = status;
    if (oauthError !== undefined) this.oauthError = oauthError;
  }
}
