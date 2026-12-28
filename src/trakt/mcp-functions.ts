/**
 * Trakt MCP Functions
 * MCP tool definitions and implementations for Trakt integration
 */

import { TraktClient } from './client.js';
import { TraktSyncEngine, PlexAPIClient } from './sync.js';
import { PlexToTraktMapper } from './mapper.js';
import {
  SyncOptions,
  MCPStatsResponse
} from './types.js';
import { DEFAULT_TRAKT_API_URL, DEFAULT_BATCH_SIZE, ACHIEVEMENT_THRESHOLDS, TRAKT_PREVIEW_LIMIT } from './constants.js';
import { SUMMARY_PREVIEW_LENGTH } from '../plex/constants.js';
import { truncate, sanitizeSearchQuery } from '../shared/utils.js';
import { TokenHolder, TraktTokenStore, getTokenHolder } from './token-store.js';
import { DeviceSignIn, getActiveSignIn, replaceActiveSignIn } from './device-auth.js';
import type { TransportMode } from '../shared/transport.js';

let legacyNoticeShown = false;

export function __resetTraktNoticeForTests(): void {
  legacyNoticeShown = false;
}

export class TraktMCPFunctions {
  private traktClient!: TraktClient;
  private syncEngine!: TraktSyncEngine;
  private tokenHolder!: TokenHolder;
  private mapper: PlexToTraktMapper;
  private isInitialized: boolean = false;
  private readonly transport: TransportMode;

  constructor(private plexClient: PlexAPIClient, opts: { transport?: TransportMode } = {}) {
    this.mapper = new PlexToTraktMapper();
    this.transport = opts.transport ?? 'stdio';
    // Client will be initialized when authentication is set up
  }

  /**
   * Get all watched movie titles from Trakt (for recommendation engine).
   * Returns null if Trakt is not configured/authenticated, or if the list could
   * not be read in full: a partial list would pass off unread films as unwatched.
   */
  async getWatchedMovieTitles(): Promise<Array<{ title: string; year: number; plays: number }> | null> {
    try {
      this.initializeTraktClient();
      const watched = await this.traktClient.getWatchedMovies();
      return watched.map((item) => ({
        title: item.movie.title,
        year: item.movie.year,
        plays: item.plays,
      }));
    } catch (error) {
      // The caller then recommends from Plex alone, so say why on stderr. Trakt
      // client errors carry only a scrubbed message: never a token, and Trakt's own
      // text only with control characters removed and its length capped.
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`Trakt watched films unavailable for recommendations: ${reason}`);
      return null;
    }
  }

  /**
   * Whether Trakt is configured and holds a token pair (from the token file or the
   * environment). get_recommendations uses Trakt only when this is true.
   */
  hasTraktSignIn(): boolean {
    try {
      this.initializeTraktClient();
      const tokens = this.traktClient.ensureTokens();
      return !!(tokens?.accessToken || tokens?.refreshToken);
    } catch {
      return false;
    }
  }

  /**
   * Initialize Trakt client with configuration
   */
  private initializeTraktClient(): void {
    if (this.isInitialized) return;

    const clientId = process.env.TRAKT_CLIENT_ID || '';
    if (!clientId) {
      throw new Error('TRAKT_CLIENT_ID environment variable is required');
    }
    if (!legacyNoticeShown && (process.env.TRAKT_CLIENT_SECRET || process.env.TRAKT_REDIRECT_URI)) {
      legacyNoticeShown = true;
      console.error(
        'Trakt: TRAKT_CLIENT_SECRET and TRAKT_REDIRECT_URI are no longer used and can be removed; ' +
          'sign-in now needs only TRAKT_CLIENT_ID.'
      );
    }

    // One holder per token file for the whole process: every session shares the
    // newest pair, and the file (once written) wins over the environment tokens.
    this.tokenHolder = getTokenHolder(TraktTokenStore.defaultPath(), {
      accessToken: process.env.TRAKT_ACCESS_TOKEN,
      refreshToken: process.env.TRAKT_REFRESH_TOKEN,
    });
    this.traktClient = new TraktClient({
      baseUrl: process.env.TRAKT_BASE_URL || DEFAULT_TRAKT_API_URL,
      clientId,
      tokens: this.tokenHolder,
    });
    this.syncEngine = new TraktSyncEngine(this.traktClient, this.plexClient);
    this.isInitialized = true;
  }

  /**
   * MCP Function: trakt_authenticate
   * Start a device-code sign-in: returns a short code and a link at once, and
   * checks for approval in the background (a tool call cannot wait that long).
   */
  async traktAuthenticate(): Promise<Record<string, unknown>> {
    this.initializeTraktClient();

    // One session must not be able to cancel another's sign-in and slip its own
    // Trakt account in (possible over HTTP, where sessions are separate clients).
    const current = getActiveSignIn();
    const currentStatus = current?.state().status;
    if (current && current.owner !== this && (currentStatus === 'starting' || currentStatus === 'pending')) {
      return {
        success: false,
        error:
          'A Trakt sign-in started in another session is still waiting for approval. ' +
          'Try again once it has been approved or has expired.'
      };
    }

    try {
      const holder = this.tokenHolder;
      const signIn = new DeviceSignIn(
        this.traktClient,
        // Saved against the generation current when Trakt approves, so a refresh
        // during the sign-in cannot make the new pair look stale.
        (tokens) =>
          holder.accept({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }, holder.generation),
        { owner: this }
      );
      replaceActiveSignIn(signIn);
      const code = await signIn.start();

      return {
        success: true,
        verificationUrl: code.verification_url,
        userCode: code.user_code,
        expiresInSeconds: code.expires_in,
        message:
          `Open ${code.verification_url}, enter the code ${code.user_code} and approve the app, ` +
          'then call trakt_complete_auth.',
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Could not start Trakt sign-in.'
      };
    }
  }

  /**
   * MCP Function: trakt_complete_auth
   * Report the sign-in started by trakt_authenticate. Never returns tokens: they
   * are saved to the token file and renewed automatically.
   */
  async traktCompleteAuth(_code?: string): Promise<Record<string, unknown>> {
    const signIn = getActiveSignIn();
    if (!signIn) {
      return {
        status: 'none',
        success: false,
        message: 'No Trakt sign-in is in progress. Run trakt_authenticate to start one.'
      };
    }

    const state = signIn.state();
    if (state.status === 'starting' || state.status === 'pending') {
      const reply: Record<string, unknown> = {
        status: 'pending',
        success: false,
        message: 'Waiting for the code to be approved on Trakt. Call trakt_complete_auth again once it is.'
      };
      // Only the session that started the sign-in sees its code.
      if (signIn.owner === this && state.status === 'pending') {
        reply.userCode = state.userCode;
        reply.verificationUrl = state.verificationUrl;
      }
      return reply;
    }

    // Another session's result is reported as such, never as this session's sign-in.
    if (signIn.owner !== this) {
      return state.status === 'approved'
        ? { status: 'approved', success: true, ownSignIn: false, message: 'A Trakt sign-in started in another session was approved.' }
        : { status: state.status, success: false, ownSignIn: false, error: `A Trakt sign-in started in another session ended (${state.status}).` };
    }

    if (state.status === 'approved') {
      this.initializeTraktClient();
      let username: string | undefined;
      try {
        username = (await this.traktClient.getCurrentUser()).username;
      } catch {
        username = undefined;
      }
      const reply: Record<string, unknown> = {
        status: 'approved',
        success: true,
        user: { username },
        message: state.warning
          ? 'Signed in to Trakt, but the tokens could not be saved: you will need to sign in again after the server restarts.'
          : 'Signed in to Trakt. The tokens are saved and renewed automatically.'
      };
      // A remote HTTP client has no use for, and should not learn, a server path; and
      // naming a file that was never written would mislead.
      if (this.transport === 'stdio' && !state.warning) reply.tokenFile = TraktTokenStore.defaultPath();
      if (state.warning) reply.warning = state.warning;
      return reply;
    }

    return { status: state.status, success: false, error: state.message };
  }

  /**
   * MCP Function: trakt_get_auth_status
   * Check current authentication status
   */
  async traktGetAuthStatus(): Promise<Record<string, unknown>> {
    this.initializeTraktClient();

    try {
      const testResult = await this.traktClient.testConnection();
      
      if (testResult.success && testResult.user) {
        return {
          authenticated: true,
          user: {
            username: testResult.user.username,
            name: testResult.user.name,
            vip: testResult.user.vip,
            joined_at: testResult.user.joined_at
          },
          config: this.traktClient.getConfig(),
          message: 'Successfully authenticated with Trakt'
        };
      } else {
        return {
          authenticated: false,
          error: testResult.error,
          message: 'Not authenticated with Trakt. Use trakt_authenticate to set up.'
        };
      }
    } catch (error) {
      return {
        authenticated: false,
        error: error instanceof Error ? error.message : 'Authentication check failed'
      };
    }
  }

  /**
   * MCP Function: trakt_sync_to_trakt
   * Sync Plex watch history to Trakt
   */
  async traktSyncToTrakt(options: {
    dryRun?: boolean;
    batchSize?: number;
    includeProgress?: boolean;
  } = {}): Promise<Record<string, unknown>> {
    if (!this.isInitialized) {
      this.initializeTraktClient();
    }

    try {
      const syncOptions: Partial<SyncOptions> = {
        direction: 'plex-to-trakt',
        dryRun: options.dryRun || false,
        batchSize: options.batchSize || DEFAULT_BATCH_SIZE,
        includeProgress: options.includeProgress || false,
        autoResolveConflicts: true
      };

      const result = await this.syncEngine.performFullSync(syncOptions);

      const maxErrors = 10;
      const truncatedErrors = result.errors.length > maxErrors
        ? [...result.errors.slice(0, maxErrors), `... and ${result.errors.length - maxErrors} more errors`]
        : result.errors;

      return {
        success: result.success,
        summary: {
          itemsProcessed: result.itemsProcessed,
          itemsAdded: result.itemsAdded,
          itemsUpdated: result.itemsUpdated,
          itemsFailed: result.itemsFailed,
          totalErrors: result.errors.length,
          duration: `${Math.round(result.duration / 1000)}s`
        },
        conflicts: result.conflicts.length > 0 ? result.conflicts.slice(0, 10) : undefined,
        errors: truncatedErrors.length > 0 ? truncatedErrors : undefined,
        startTime: result.startTime.toISOString(),
        endTime: result.endTime.toISOString(),
        dryRun: syncOptions.dryRun
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Sync failed'
      };
    }
  }

  /**
   * MCP Function: trakt_sync_from_trakt
   * Get Trakt watch history for comparison
   */
  async traktSyncFromTrakt(): Promise<Record<string, unknown>> {
    if (!this.isInitialized) {
      this.initializeTraktClient();
    }

    try {
      const [watchedMovies, watchedShows] = await Promise.all([
        this.traktClient.getWatchedMovies(),
        this.traktClient.getWatchedShows()
      ]);

      return {
        success: true,
        trakt_data: {
          movies: {
            count: watchedMovies.length,
            items: watchedMovies.slice(0, TRAKT_PREVIEW_LIMIT).map(item => ({
              title: item.movie.title,
              year: item.movie.year,
              plays: item.plays,
              lastWatched: item.last_watched_at
            })),
            totalShowing: Math.min(TRAKT_PREVIEW_LIMIT, watchedMovies.length)
          },
          shows: {
            count: watchedShows.length,
            items: watchedShows.slice(0, TRAKT_PREVIEW_LIMIT).map(item => {
              // Trakt stopped sending `seasons` here, so the count is unknown (null) unless it does.
              const totalEpisodes = Array.isArray(item.seasons)
                ? item.seasons.reduce((sum, season) => sum + season.episodes.length, 0)
                : null;
              return {
                title: item.show.title,
                year: item.show.year,
                totalEpisodes,
                lastWatched: item.last_watched_at
              };
            }),
            totalShowing: Math.min(TRAKT_PREVIEW_LIMIT, watchedShows.length)
          }
        },
        message: 'Retrieved watch history from Trakt (comparison data)'
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to fetch Trakt data'
      };
    }
  }

  /**
   * MCP Function: trakt_get_user_stats
   * Get enhanced user statistics from Trakt
   */
  async traktGetUserStats(userId?: number): Promise<Record<string, unknown>> {
    if (!this.isInitialized) {
      this.initializeTraktClient();
    }

    try {
      const [user, stats] = await Promise.all([
        this.traktClient.getCurrentUser(),
        this.traktClient.getUserStats()
      ]);

      const totalHours = Math.round((stats.movies.minutes + stats.episodes.minutes) / 60);
      const totalWatched = stats.movies.watched + stats.episodes.watched;

      const enhancedStats: MCPStatsResponse = {
        userId: userId || 0,
        userName: user.name || user.username,
        traktStats: stats,
        enhancedStats: {
          totalHours,
          averageRating: 0, // Would need rating data
          topGenres: [], // Would need detailed analysis
          recentActivity: [], // Would need recent activity endpoint
          milestones: [
            {
              type: `${ACHIEVEMENT_THRESHOLDS.movies} Movies Watched`,
              achieved: stats.movies.watched >= ACHIEVEMENT_THRESHOLDS.movies,
              progress: stats.movies.watched,
              target: ACHIEVEMENT_THRESHOLDS.movies
            },
            {
              type: `${ACHIEVEMENT_THRESHOLDS.episodes} Episodes Watched`,
              achieved: stats.episodes.watched >= ACHIEVEMENT_THRESHOLDS.episodes,
              progress: stats.episodes.watched,
              target: ACHIEVEMENT_THRESHOLDS.episodes
            },
            {
              type: `${ACHIEVEMENT_THRESHOLDS.hours} Hours Watched`,
              achieved: totalHours >= ACHIEVEMENT_THRESHOLDS.hours,
              progress: totalHours,
              target: ACHIEVEMENT_THRESHOLDS.hours
            }
          ]
        },
        generatedAt: new Date().toISOString()
      };

      return {
        success: true,
        stats: enhancedStats,
        message: `Statistics for ${user.username} retrieved from Trakt`
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get user stats'
      };
    }
  }

  /**
   * MCP Function: trakt_start_scrobbling
   * Enable real-time scrobbling
   */
  async traktStartScrobbling(sessionData: {
    ratingKey: string;
    title: string;
    type: 'movie' | 'episode';
    progress: number;
    duration?: number;
  }): Promise<Record<string, unknown>> {
    if (!this.isInitialized) {
      this.initializeTraktClient();
    }

    try {
      // This would integrate with real Plex session monitoring
      // For now, demonstrate the capability
      
      return {
        success: true,
        message: 'Scrobbling capability initialized',
        note: 'Real-time scrobbling requires integration with Plex webhook system',
        sessionData: {
          ratingKey: sessionData.ratingKey,
          title: sessionData.title,
          type: sessionData.type,
          progress: sessionData.progress
        }
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to start scrobbling'
      };
    }
  }

  /**
   * MCP Function: trakt_get_sync_status
   * Check current sync status
   */
  async traktGetSyncStatus(): Promise<Record<string, unknown>> {
    if (!this.isInitialized) {
      return {
        syncInProgress: false,
        error: 'Trakt client not initialized'
      };
    }

    const status = this.syncEngine.getSyncStatus();
    
    return {
      syncInProgress: status.inProgress,
      syncId: status.syncId,
      message: status.inProgress ? 'Sync in progress' : 'No active sync'
    };
  }

  /**
   * MCP Function: trakt_search
   * Search for content on Trakt
   */
  async traktSearch(query: string, type?: 'movie' | 'show', year?: number, limit?: number): Promise<Record<string, unknown>> {
    if (!this.isInitialized) {
      this.initializeTraktClient();
    }

    const sanitizedQuery = sanitizeSearchQuery(query);
    const effectiveLimit = limit || TRAKT_PREVIEW_LIMIT;
    try {
      const results = await this.traktClient.search(sanitizedQuery, type, year);

      return {
        success: true,
        query,
        type: type || 'all',
        year,
        results: results.slice(0, effectiveLimit).map(result => {
          const media = result.type === 'movie' ? result.movie : result.show;
          return {
            type: result.type,
            score: result.score,
            [result.type]: {
              title: media?.title,
              year: media?.year,
              ids: media?.ids,
              overview: media?.overview ? truncate(media.overview, SUMMARY_PREVIEW_LENGTH) : undefined
            }
          };
        }),
        totalResults: results.length,
        showing: Math.min(effectiveLimit, results.length)
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Search failed'
      };
    }
  }
}