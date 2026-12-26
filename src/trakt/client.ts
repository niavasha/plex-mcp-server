/**
 * Trakt.tv API Client
 * Handles authentication, rate limiting, and API communication
 */

import axios, { AxiosInstance, AxiosError, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import {
  TraktConfig,
  TraktUser,
  TraktMovie,
  TraktShow,
  TraktWatchedMovie,
  TraktWatchedShow,
  TraktScrobbleItem,
  TraktScrobbleResponse,
  TraktSyncRequest,
  TraktSyncResult,
  TraktUserStats,
  TraktProgress,
  TraktAPIError,
  TraktDeviceCode,
  StoredTokens,
} from './types.js';
import {
  TRAKT_AUTH_URL,
  TRAKT_API_TIMEOUT,
  TRAKT_INITIAL_RATE_LIMIT_DELAY,
  TRAKT_DEFAULT_RETRY_AFTER,
  TRAKT_MAX_RETRY_AFTER,
  TRAKT_RATE_LIMIT_BACKOFF_MULTIPLIER,
  TRAKT_PAGE_SIZE,
  TRAKT_MAX_PAGES,
} from './constants.js';
import { sleep } from '../shared/utils.js';
import { TokenHolder } from './token-store.js';
import { TraktPagingError, TraktRequestError } from './errors.js';
import type { DeviceAuthApi } from './device-auth.js';

export interface TraktSearchResult {
  type: string;
  score: number;
  movie?: TraktMovie;
  show?: TraktShow;
}

/** What each API request remembers about the token it was sent with, and when it was sent. */
type TrackedConfig = InternalAxiosRequestConfig & {
  _traktGeneration?: number;
  _traktRetried?: boolean;
  /** How many 429s the client had seen when this request was sent. */
  _traktRateLimits?: number;
};

/**
 * Turn any failure into a TraktRequestError: axios errors hold the request config
 * (Bearer header, refresh-token body), so they must never reach a log or a client.
 */
function scrub(error: unknown): TraktRequestError {
  if (error instanceof TraktRequestError) return error;
  const e = error as AxiosError | undefined;
  const status = e?.response?.status;
  const data = e?.response?.data;
  let oauthError: string | undefined;
  let description: string | undefined;
  if (data && typeof data === 'object') {
    const d = data as Partial<TraktAPIError>;
    // Callers compare this code and quote it in messages, so keep it only when it is one
    // (such as "invalid_grant"), never as free text.
    if (typeof d.error === 'string' && /^[a-z_]{1,64}$/.test(d.error)) oauthError = d.error;
    const text = d.error_description || d.error;
    // Trakt's text reaches the AI client and stderr verbatim, so strip every control and
    // format character (C0/C1 controls, bidi and zero-width marks, line separators), the
    // invisible variation selectors and filler letters that could hide text from a reader,
    // and cap its length.
    if (typeof text === 'string' && text) {
      description = text
        .replace(/[\p{Cc}\p{Cf}\u2028\u2029\u034f\u115f\u1160\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
    }
  }
  const message = description
    ? `Trakt API Error: ${description}`
    : status
      ? `Trakt request failed (HTTP ${status})`
      : `Trakt request failed (${typeof e?.code === 'string' ? e.code : 'network error'})`;
  return new TraktRequestError(message, status, oauthError);
}

/**
 * A pagination header as a non-negative integer, or undefined when it is absent.
 * A header that is present but unreadable ("", "abc", "-1", "2.5") is a TraktPagingError:
 * taken for "absent", it would end the walk on page 1 and pass one page off as the list.
 * The message never quotes the value.
 */
function paginationHeader(response: AxiosResponse<unknown>, name: string, path: string, page: number): number | undefined {
  const raw: unknown = (response.headers as Record<string, unknown> | undefined)?.[name];
  if (raw === undefined || raw === null) return undefined;
  const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  if (!/^\d+$/.test(text)) {
    throw new TraktPagingError(`Trakt listing ${path} sent an unreadable ${name} header on page ${page}`);
  }
  return Number(text);
}

/**
 * Seconds to wait from a Retry-After header, at most TRAKT_MAX_RETRY_AFTER; a missing,
 * date-form or other value gets the default.
 */
function retryAfterSeconds(raw: unknown): number {
  const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  return /^\d+$/.test(text) ? Math.min(Number(text), TRAKT_MAX_RETRY_AFTER) : TRAKT_DEFAULT_RETRY_AFTER;
}

export class TraktClient implements DeviceAuthApi {
  private config: TraktConfig;
  private readonly authUrl: string;
  private readonly tokens: TokenHolder;
  private http: AxiosInstance;
  private authHttp: AxiosInstance;
  private rateLimitDelay: number = TRAKT_INITIAL_RATE_LIMIT_DELAY;
  private lastRequestTime: number = 0;
  /** 429s seen so far: only a request sent after the latest one may end its back-off. */
  private rateLimits: number = 0;

  constructor(config: TraktConfig) {
    this.config = config;
    this.authUrl = config.authUrl ?? TRAKT_AUTH_URL;
    this.tokens =
      config.tokens ?? new TokenHolder(null, { accessToken: config.accessToken, refreshToken: config.refreshToken });
    const headers = {
      'Content-Type': 'application/json',
      'trakt-api-version': '2',
      'trakt-api-key': config.clientId,
      'User-Agent': 'PlexMCPServer/1.0'
    };
    this.http = axios.create({ baseURL: config.baseUrl, timeout: TRAKT_API_TIMEOUT, headers });
    // Sign-in calls: no Bearer header, no refresh-on-401 (a failed refresh must not refresh).
    // No redirects: following one would resend a refresh-token body to wherever it points.
    this.authHttp = axios.create({ baseURL: this.authUrl, timeout: TRAKT_API_TIMEOUT, headers, maxRedirects: 0 });
    this.authHttp.interceptors.response.use(undefined, (error: unknown) => {
      throw scrub(error);
    });

    this.setupInterceptors();
  }

  private setupInterceptors(): void {
    // Request interceptor for authentication and rate limiting
    this.http.interceptors.request.use(async (config: TrackedConfig) => {
      // Rate limiting - ensure we don't exceed limits. A 429 that lands while this
      // request waits its turn raises the spacing, so wait again against the new value:
      // otherwise the request goes out inside that 429's Retry-After window.
      let rateLimitsSeen: number;
      do {
        rateLimitsSeen = this.rateLimits;
        const timeSinceLastRequest = Date.now() - this.lastRequestTime;
        if (timeSinceLastRequest < this.rateLimitDelay) {
          await sleep(this.rateLimitDelay - timeSinceLastRequest);
        }
      } while (rateLimitsSeen !== this.rateLimits);
      this.lastRequestTime = Date.now();
      config._traktRateLimits = rateLimitsSeen;

      // The shared holder may have a newer pair than this client last used
      // (another session refreshed, or a sign-in finished).
      const tokens = this.ensureTokens();
      config._traktGeneration = this.tokens.generation;
      if (tokens?.accessToken) {
        config.headers.Authorization = `Bearer ${tokens.accessToken}`;
      }

      return config;
    });

    // Response interceptor for error handling and token refresh
    this.http.interceptors.response.use(
      (response) => {
        // A success ends the 429 back-off, so one rate limit does not slow every later
        // request; but only for a request sent after the latest 429. A reply to an earlier
        // one (a parallel walk's request already in flight) says nothing about that 429.
        if ((response.config as TrackedConfig)._traktRateLimits === this.rateLimits) {
          this.rateLimitDelay = TRAKT_INITIAL_RATE_LIMIT_DELAY;
        }
        return response;
      },
      async (error: AxiosError) => {
        const config = error.config as TrackedConfig | undefined;

        if (error.response?.status === 429 && config) {
          // Rate limited - increase delay and retry
          this.rateLimits++;
          const retryAfter = retryAfterSeconds(error.response.headers['retry-after']);
          this.rateLimitDelay = Math.min(
            Math.max(this.rateLimitDelay * TRAKT_RATE_LIMIT_BACKOFF_MULTIPLIER, retryAfter * 1000),
            TRAKT_MAX_RETRY_AFTER * 1000
          );

          console.warn(`Trakt rate limit hit. Waiting ${retryAfter}s before retry. New delay: ${this.rateLimitDelay}ms`);

          await sleep(retryAfter * 1000);
          return this.http.request(config);
        }

        // One refresh-and-retry per request, so a 401 that persists cannot loop.
        if (error.response?.status === 401 && config && !config._traktRetried) {
          config._traktRetried = true;
          const sentWith = config._traktGeneration ?? -1;
          try {
            // If the holder already moved past the pair this request used, just retry.
            if (this.tokens.generation <= sentWith) {
              await this.tokens.refresh((refreshToken) => this.postRefresh(refreshToken));
            }
          } catch (refreshError) {
            const message = refreshError instanceof Error ? refreshError.message : 'Trakt sign-in failed.';
            throw new TraktRequestError(message, 401);
          }
          return this.http.request(config);
        }

        throw scrub(error);
      }
    );
  }

  private async postRefresh(refreshToken: string): Promise<{ access_token: string; refresh_token: string }> {
    const response = await this.authHttp.post<{ access_token: string; refresh_token: string }>('/oauth/token', {
      refresh_token: refreshToken,
      client_id: this.config.clientId,
      grant_type: 'refresh_token',
    });
    return response.data;
  }

  /** Start a device sign-in: Trakt returns a short code for the user to enter. */
  async requestDeviceCode(): Promise<TraktDeviceCode> {
    const response = await this.authHttp.post<TraktDeviceCode>('/oauth/device/code', {
      client_id: this.config.clientId,
    });
    return response.data;
  }

  /**
   * Ask once whether the user has approved the device code. Every HTTP status is
   * returned, not thrown: Trakt answers "still waiting" with a 400 and no body.
   */
  async pollDeviceToken(code: string, signal: AbortSignal): Promise<{ status: number; body: string }> {
    const response = await this.authHttp.post<string>(
      '/oauth/device/token',
      { code, client_id: this.config.clientId },
      { signal, validateStatus: () => true, transformResponse: [(data: unknown) => data], responseType: 'text' }
    );
    return { status: response.status, body: typeof response.data === 'string' ? response.data : '' };
  }

  /** The current token pair, taking a newer one from the token file if there is one. */
  ensureTokens(): StoredTokens | null {
    return this.tokens.ensureLoaded();
  }

  /**
   * Get current user information
   */
  async getCurrentUser(): Promise<TraktUser> {
    const response = await this.http.get<TraktUser>('/users/me');
    return response.data;
  }

  /**
   * Every film on the user's watched list, read page by page.
   */
  async getWatchedMovies(): Promise<TraktWatchedMovie[]> {
    return this.getAllPages<TraktWatchedMovie>('/sync/watched/movies', (item) => item.movie?.ids?.trakt);
  }

  /**
   * Every show on the user's watched list, read page by page.
   */
  async getWatchedShows(): Promise<TraktWatchedShow[]> {
    return this.getAllPages<TraktWatchedShow>('/sync/watched/shows', (item) => item.show?.ids?.trakt);
  }

  /**
   * Read every page of a Trakt list endpoint, TRAKT_PAGE_SIZE items at a time.
   *
   * Trakt's OpenAPI spec documents /sync/watched/{type} as unpaginated, but live
   * (checked 2026-12-25) it returns 100 items a page with X-Pagination-* headers.
   * Trakt marks a paginated reply with those headers, so a first reply with no page
   * count is the whole list, which also covers a return to the documented behaviour.
   * Otherwise pages are read until the page count is reached or a page comes back
   * empty. There is no "short page" stop, because Trakt may clamp `limit` below what
   * was asked for. Every page must report the same X-Pagination-Item-Count (a
   * removal mid-walk shifts later pages and would skip an item unseen), and the
   * distinct items read must match it at the end. That catches one change during the
   * walk, not every pair: a removal from a page already read plus an addition to a page
   * still to come, between the same two requests, keeps both counts and skips an item.
   *
   * A failure on page 1 is thrown as it came, so callers can tell Trakt being
   * down from a walk that broke partway. Every later problem is a
   * TraktPagingError whose message holds only the path, pages, counts and, for a
   * failed request, scrub()'s cleaned and shortened version of Trakt's error text.
   *
   * The walk is bounded: it goes on only while the page number is below a page
   * count that may not exceed TRAKT_MAX_PAGES, and a larger count fails at once
   * rather than after hundreds of requests a second apart.
   */
  private async getAllPages<T>(path: string, keyOf: (item: T) => number | undefined): Promise<T[]> {
    const all: T[] = [];
    const seen = new Set<number>();
    let unkeyed = 0;
    let previousKeys: string | undefined;
    let itemCount: number | undefined;

    for (let page = 1; ; page++) {
      let response: AxiosResponse<unknown>;
      try {
        response = await this.http.get<unknown>(path, { params: { page, limit: TRAKT_PAGE_SIZE } });
      } catch (error) {
        if (page === 1) throw scrub(error);
        throw new TraktPagingError(
          `Trakt listing ${path} failed on page ${page} after ${all.length} items: ${scrub(error).message}`
        );
      }

      const items = response.data;
      if (!Array.isArray(items)) {
        throw new TraktPagingError(`Trakt listing ${path} returned ${typeof items}, not a list, on page ${page}`);
      }
      const pageCount = paginationHeader(response, 'x-pagination-page-count', path, page);
      if (pageCount === undefined && page > 1) {
        throw new TraktPagingError(
          `Trakt listing ${path} lost its pagination headers on page ${page} after ${all.length} items`
        );
      }
      if (pageCount !== undefined && pageCount > TRAKT_MAX_PAGES) {
        throw new TraktPagingError(
          `Trakt listing ${path} reports ${pageCount} pages, more than the ${TRAKT_MAX_PAGES} this client reads`
        );
      }
      const pageItemCount = paginationHeader(response, 'x-pagination-item-count', path, page);
      if (pageItemCount !== undefined) {
        if (itemCount !== undefined && pageItemCount !== itemCount) {
          throw new TraktPagingError(
            `Trakt listing ${path} changed while it was read: page ${page} reports ${pageItemCount} items, an earlier page ${itemCount}`
          );
        }
        itemCount = pageItemCount;
      }

      if (items.length === 0) break;

      // Items without an ID can't be compared, so they never count as a repeat.
      const keys = (items as T[]).map(keyOf);
      if (keys.every((key) => key !== undefined)) {
        const pageKeys = JSON.stringify(keys);
        if (pageKeys === previousKeys) {
          throw new TraktPagingError(
            `Trakt listing ${path} returned the same page twice at page ${page} (Trakt ignored the page parameter)`
          );
        }
        previousKeys = pageKeys;
      }
      for (const key of keys) {
        if (key === undefined) unkeyed++;
        else seen.add(key);
      }
      all.push(...(items as T[]));

      if (pageCount === undefined || page >= pageCount) break;
    }

    const distinct = seen.size + unkeyed;
    if (itemCount !== undefined && distinct !== itemCount) {
      throw new TraktPagingError(
        `Trakt listing ${path} gave ${distinct} distinct items but reported ${itemCount}`
      );
    }
    return all;
  }

  /**
   * Get user statistics
   */
  async getUserStats(): Promise<TraktUserStats> {
    const response = await this.http.get<TraktUserStats>('/users/me/stats');
    return response.data;
  }

  /**
   * Get watching progress
   */
  async getWatchingProgress(): Promise<TraktProgress[]> {
    const response = await this.http.get<TraktProgress[]>('/sync/playback');
    return response.data;
  }

  /**
   * Sync watched movies to Trakt
   */
  async syncWatchedMovies(movies: TraktSyncRequest['movies']): Promise<TraktSyncResult> {
    const response = await this.http.post<TraktSyncResult>('/sync/history', {
      movies
    });
    return response.data;
  }

  /**
   * Sync watched shows to Trakt
   */
  async syncWatchedShows(shows: TraktSyncRequest['shows']): Promise<TraktSyncResult> {
    const response = await this.http.post<TraktSyncResult>('/sync/history', {
      shows
    });
    return response.data;
  }

  /**
   * Sync watched episodes to Trakt
   */
  async syncWatchedEpisodes(episodes: TraktSyncRequest['episodes']): Promise<TraktSyncResult> {
    const response = await this.http.post<TraktSyncResult>('/sync/history', {
      episodes
    });
    return response.data;
  }

  /**
   * Start scrobbling (watching started)
   */
  async scrobbleStart(item: TraktScrobbleItem): Promise<TraktScrobbleResponse> {
    const response = await this.http.post<TraktScrobbleResponse>('/scrobble/start', item);
    return response.data;
  }

  /**
   * Pause scrobbling (watching paused)
   */
  async scrobblePause(item: TraktScrobbleItem): Promise<TraktScrobbleResponse> {
    const response = await this.http.post<TraktScrobbleResponse>('/scrobble/pause', item);
    return response.data;
  }

  /**
   * Stop scrobbling (watching stopped/finished)
   */
  async scrobbleStop(item: TraktScrobbleItem): Promise<TraktScrobbleResponse> {
    const response = await this.http.post<TraktScrobbleResponse>('/scrobble/stop', item);
    return response.data;
  }

  /**
   * Remove items from watch history
   */
  async removeFromHistory(request: TraktSyncRequest): Promise<TraktSyncResult> {
    const response = await this.http.post<TraktSyncResult>('/sync/history/remove', request);
    return response.data;
  }

  /**
   * Search for movies/shows on Trakt
   */
  async search(query: string, type?: 'movie' | 'show', year?: number): Promise<TraktSearchResult[]> {
    const params = new URLSearchParams({ query });
    if (type) params.append('type', type);
    if (year) params.append('year', year.toString());

    const response = await this.http.get(`/search/${type || 'movie,show'}?${params.toString()}`);
    return response.data;
  }

  /**
   * Get movie details by Trakt ID
   */
  async getMovie(id: string | number): Promise<TraktMovie> {
    const response = await this.http.get(`/movies/${id}?extended=full`);
    return response.data;
  }

  /**
   * Get show details by Trakt ID
   */
  async getShow(id: string | number): Promise<TraktShow> {
    const response = await this.http.get(`/shows/${id}?extended=full`);
    return response.data;
  }

  /**
   * Test API connection and authentication
   */
  async testConnection(): Promise<{ success: boolean; user?: TraktUser; error?: string }> {
    try {
      if (!this.ensureTokens()?.accessToken) {
        return { success: false, error: 'No access token configured' };
      }

      const user = await this.getCurrentUser();
      return { success: true, user };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      };
    }
  }

  /**
   * Current configuration, safe to return to a client: an explicit allowlist, so
   * a field added to TraktConfig later (a token, a holder) can never leak through.
   */
  getConfig(): { baseUrl: string; authUrl: string; clientId: string } {
    return { baseUrl: this.config.baseUrl, authUrl: this.authUrl, clientId: this.config.clientId };
  }
}