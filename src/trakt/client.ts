/**
 * Trakt.tv API Client
 * Handles authentication, rate limiting, and API communication
 */

import axios, { AxiosInstance, AxiosError, InternalAxiosRequestConfig } from 'axios';
import {
  TraktConfig,
  TraktTokens,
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
  TRAKT_OAUTH_URL,
  TRAKT_AUTH_URL,
  TRAKT_API_TIMEOUT,
  TRAKT_INITIAL_RATE_LIMIT_DELAY,
  TRAKT_DEFAULT_RETRY_AFTER,
  TRAKT_RATE_LIMIT_BACKOFF_MULTIPLIER,
} from './constants.js';
import { sleep } from '../shared/utils.js';
import { TokenHolder } from './token-store.js';
import { TraktRequestError } from './errors.js';
import type { DeviceAuthApi } from './device-auth.js';

export interface TraktSearchResult {
  type: string;
  score: number;
  movie?: TraktMovie;
  show?: TraktShow;
}

/** What each API request remembers about the token it was sent with. */
type TrackedConfig = InternalAxiosRequestConfig & {
  _traktGeneration?: number;
  _traktRetried?: boolean;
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
    if (typeof d.error === 'string') oauthError = d.error;
    const text = d.error_description || d.error;
    if (typeof text === 'string' && text) description = text;
  }
  const message = description
    ? `Trakt API Error: ${description}`
    : status
      ? `Trakt request failed (HTTP ${status})`
      : `Trakt request failed (${typeof e?.code === 'string' ? e.code : 'network error'})`;
  return new TraktRequestError(message, status, oauthError);
}

export class TraktClient implements DeviceAuthApi {
  private config: TraktConfig;
  private readonly authUrl: string;
  private readonly tokens: TokenHolder;
  private http: AxiosInstance;
  private authHttp: AxiosInstance;
  private rateLimitDelay: number = TRAKT_INITIAL_RATE_LIMIT_DELAY;
  private lastRequestTime: number = 0;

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
    this.authHttp = axios.create({ baseURL: this.authUrl, timeout: TRAKT_API_TIMEOUT, headers });
    this.authHttp.interceptors.response.use(undefined, (error: unknown) => {
      throw scrub(error);
    });

    this.setupInterceptors();
  }

  private setupInterceptors(): void {
    // Request interceptor for authentication and rate limiting
    this.http.interceptors.request.use(async (config: TrackedConfig) => {
      // Rate limiting - ensure we don't exceed limits
      const now = Date.now();
      const timeSinceLastRequest = now - this.lastRequestTime;
      if (timeSinceLastRequest < this.rateLimitDelay) {
        await sleep(this.rateLimitDelay - timeSinceLastRequest);
      }
      this.lastRequestTime = Date.now();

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
      (response) => response,
      async (error: AxiosError) => {
        const config = error.config as TrackedConfig | undefined;

        if (error.response?.status === 429 && config) {
          // Rate limited - increase delay and retry
          const retryAfter = parseInt(error.response.headers['retry-after'] || String(TRAKT_DEFAULT_RETRY_AFTER));
          this.rateLimitDelay = Math.max(this.rateLimitDelay * TRAKT_RATE_LIMIT_BACKOFF_MULTIPLIER, retryAfter * 1000);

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
   * Generate OAuth authorization URL
   * @deprecated Out-of-band sign-in is being removed; use device sign-in.
   */
  generateAuthUrl(state?: string): string {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri ?? '',
      state: state || 'default'
    });

    return `${TRAKT_OAUTH_URL}?${params.toString()}`;
  }

  /**
   * Exchange authorization code for access token
   * @deprecated Out-of-band sign-in is being removed; use device sign-in.
   */
  async exchangeCodeForToken(code: string): Promise<TraktTokens> {
    try {
      const response = await this.authHttp.post<TraktTokens>('/oauth/token', {
        code,
        client_id: this.config.clientId,
        redirect_uri: this.config.redirectUri,
        grant_type: 'authorization_code'
      });

      const tokens = response.data;
      tokens.created_at = Math.floor(Date.now() / 1000);
      this.tokens.accept(
        { accessToken: tokens.access_token, refreshToken: tokens.refresh_token },
        this.tokens.generation
      );
      return tokens;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Token exchange failed: ${msg}`);
    }
  }

  /**
   * Get current user information
   */
  async getCurrentUser(): Promise<TraktUser> {
    const response = await this.http.get<TraktUser>('/users/me');
    return response.data;
  }

  /**
   * Get user's watched movies
   */
  async getWatchedMovies(): Promise<TraktWatchedMovie[]> {
    const response = await this.http.get<TraktWatchedMovie[]>('/sync/watched/movies');
    return response.data;
  }

  /**
   * Get user's watched shows
   */
  async getWatchedShows(): Promise<TraktWatchedShow[]> {
    const response = await this.http.get<TraktWatchedShow[]>('/sync/watched/shows');
    return response.data;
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