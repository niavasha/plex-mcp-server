/**
 * Trakt API constants and configuration defaults
 */

export const DEFAULT_TRAKT_API_URL = "https://api.trakt.tv";
/** Every OAuth route (device code, device token, token refresh) lives here, not on the API host. */
export const TRAKT_AUTH_URL = "https://auth.trakt.tv";
export const TRAKT_API_TIMEOUT = 10000;
export const TRAKT_INITIAL_RATE_LIMIT_DELAY = 1000;
export const TRAKT_DEFAULT_RETRY_AFTER = 60;
/**
 * Longest 429 wait honoured, in seconds (one hour). Node fires any timer above 2^31-1 ms
 * (about 24.8 days) after 1 ms, so an uncapped Retry-After could turn the wait off.
 */
export const TRAKT_MAX_RETRY_AFTER = 3600;
export const TRAKT_RATE_LIMIT_BACKOFF_MULTIPLIER = 2;
export const TRAKT_BATCH_DELAY_MS = 1000;
export const DEFAULT_BATCH_SIZE = 50;
export const INCREMENTAL_BATCH_SIZE = 25;
export const TRAKT_PREVIEW_LIMIT = 100;
/** Items requested per page from paginated Trakt endpoints; Trakt caps `limit` at 250 (checked 2026-12-25). */
export const TRAKT_PAGE_SIZE = 250;
/**
 * Safety stop for a paged walk: 200 pages of 250 is 50,000 items. It bounds requests,
 * not time: requests are about a second apart, so a walk of more than ~55 pages
 * outlasts an MCP client's default 60 s tool-call timeout.
 */
export const TRAKT_MAX_PAGES = 200;

export const ACHIEVEMENT_THRESHOLDS = {
  movies: 100,
  episodes: 1000,
  hours: 100,
} as const;
