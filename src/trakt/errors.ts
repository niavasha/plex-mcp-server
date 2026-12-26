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

/**
 * A paged Trakt listing broke after its first page, or could not be read to its
 * end, so the items read so far are incomplete and must not be shown as the
 * whole list.
 *
 * Like TraktRequestError it carries only a message, built from the path, page
 * numbers and counts, plus Trakt's own error text after scrub() has cleaned and
 * shortened it. It keeps no cause, no raw reply body and no axios objects,
 * because a successful axios response still holds the Bearer header.
 */
export class TraktPagingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraktPagingError";
  }
}
