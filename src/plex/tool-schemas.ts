/**
 * MCP tool schema definitions for Plex tools.
 * Defined once, used by both servers.
 */

import { PLEX_TYPE_IDS } from "./constants.js";

/** Every media type the server resolves to a Plex type id, so the schemas cannot drift from PLEX_TYPE_IDS. */
const MEDIA_TYPES = Object.keys(PLEX_TYPE_IDS);

const GET_LIBRARIES_SCHEMA = {
  name: "get_libraries",
  description: "Get all Plex libraries",
  inputSchema: {
    type: "object" as const,
    properties: {},
  },
};

const GET_LIBRARY_ITEMS_SCHEMA = {
  name: "get_library_items",
  description: "List items in a library with pagination (useful for large libraries)",
  inputSchema: {
    type: "object" as const,
    properties: {
      libraryKey: { type: "string", description: "Library section key" },
      type: {
        type: "string",
        description: `Media type (${MEDIA_TYPES.join(", ")})`,
        enum: MEDIA_TYPES,
      },
      limit: { type: "number", description: "Number of items to return (default: 1000)", default: 1000 },
      offset: { type: "number", description: "Zero-based offset for pagination (default: 0)", default: 0 },
      sort: { type: "string", description: "Sort order (optional, e.g., titleSort:asc)" },
    },
    required: ["libraryKey"],
  },
};

const EXPORT_LIBRARY_SCHEMA = {
  name: "export_library",
  description:
    "Export a full library as JSON. Over stdio it is written to a file under ./exports; over HTTP it is kept for the session and read with resources/read using the resourceUri in the result (clients on protocol 2025-06-18 or later also get a resource link)",
  inputSchema: {
    type: "object" as const,
    properties: {
      libraryKey: { type: "string", description: "Library section key" },
      type: {
        type: "string",
        description: `Media type (${MEDIA_TYPES.join(", ")})`,
        enum: MEDIA_TYPES,
      },
      outputPath: {
        type: "string",
        description:
          "Optional relative path under ./exports (default: library_{key}_{timestamp}_{random}.json). stdio only; ignored over HTTP",
      },
      pageSize: { type: "number", description: "Items per page for export (default: 500)", default: 500 },
    },
    required: ["libraryKey"],
  },
};

const SEARCH_MEDIA_SCHEMA = {
  name: "search_media",
  description: "Search for media in Plex libraries",
  inputSchema: {
    type: "object" as const,
    properties: {
      query: { type: "string", description: "Search query" },
      type: {
        type: "string",
        description: `Media type (${MEDIA_TYPES.join(", ")})`,
        enum: MEDIA_TYPES,
      },
      libraryKey: { type: "string", description: "Library section key to restrict search (optional)" },
      limit: { type: "number", description: "Number of items to return (default: 500)", default: 500 },
      offset: { type: "number", description: "Zero-based offset for pagination (default: 0)", default: 0 },
    },
    required: ["query"],
  },
};

const GET_RECENTLY_ADDED_SCHEMA = {
  name: "get_recently_added",
  description:
    "Get recently added media across all libraries. TV is grouped by season, so a new episode of an existing season is not listed; " +
    "pass type and libraryKey to list items of one type (e.g. episode) newest first.",
  inputSchema: {
    type: "object" as const,
    properties: {
      limit: { type: "number", description: "Number of items to return (default: 50)", default: 50 },
      type: {
        type: "string",
        description: "List only this media type, newest first (requires libraryKey)",
        enum: MEDIA_TYPES,
      },
      libraryKey: { type: "string", description: "Library section key to list from (required with type)" },
    },
  },
};

const GET_ON_DECK_SCHEMA = {
  name: "get_on_deck",
  description: "Get on deck (continue watching) items",
  inputSchema: {
    type: "object" as const,
    properties: {},
  },
};

const GET_MEDIA_DETAILS_SCHEMA = {
  name: "get_media_details",
  description:
    "Get detailed information about a specific media item. userRating is the token owner's own rating " +
    "(0-10, null when they have not rated it); rating and audienceRating are critic and audience scores",
  inputSchema: {
    type: "object" as const,
    properties: {
      ratingKey: { type: "string", description: "The rating key of the media item" },
    },
    required: ["ratingKey"],
  },
};

const GET_RATED_ITEMS_SCHEMA = {
  name: "get_rated_items",
  description:
    "List the movies, shows and seasons the token owner has rated themselves, highest userRating first. " +
    "userRating is their own 0-10 rating; rating and audienceRating are critic and audience scores. " +
    "Unrated items are not listed, and watching an item does not rate it",
  inputSchema: {
    type: "object" as const,
    properties: {
      libraryKey: { type: "string", description: "Library section key (optional; default: all movie and show libraries)" },
      type: {
        type: "string",
        description: "Item type (default: movie, show and season)",
        enum: ["movie", "show", "season", "episode"],
      },
      limit: { type: "number", description: "Maximum number of items to return (default: 500)", default: 500 },
    },
  },
};

const GET_ACTIVE_SESSIONS_SCHEMA = {
  name: "get_active_sessions",
  description:
    "Get currently active Plex streams — who is watching what right now, " +
    "including player state, session location, transcode decisions and media quality",
  inputSchema: {
    type: "object" as const,
    properties: {},
  },
};

const GET_EDITABLE_FIELDS_SCHEMA = {
  name: "get_editable_fields",
  description: "Get editable fields, available tags and locked fields for a media item",
  inputSchema: {
    type: "object" as const,
    properties: {
      ratingKey: { type: "string", description: "The rating key of the media item" },
    },
    required: ["ratingKey"],
  },
};

const GET_PLAYLIST_ITEMS_SCHEMA = {
  name: "get_playlist_items",
  description: "Get items in a Plex playlist",
  inputSchema: {
    type: "object" as const,
    properties: {
      playlistId: { type: "string", description: "Playlist rating key" },
    },
    required: ["playlistId"],
  },
};

const GET_PLAYLISTS_SCHEMA = {
  name: "get_playlists",
  description: "Get all Plex playlists",
  inputSchema: {
    type: "object" as const,
    properties: {},
  },
};

const GET_WATCHLIST_SCHEMA = {
  name: "get_watchlist",
  description: "Get the user's Plex watchlist",
  inputSchema: {
    type: "object" as const,
    properties: {},
  },
};

const GET_RECENTLY_WATCHED_SCHEMA = {
  name: "get_recently_watched",
  description: "Get recently watched movies and shows",
  inputSchema: {
    type: "object" as const,
    properties: {
      limit: { type: "number", description: "Number of items to return (default: 100)", default: 100 },
      mediaType: {
        type: "string",
        description: "Filter by media type (movie, show, episode, all)",
        enum: ["movie", "show", "episode", "all"],
        default: "all",
      },
    },
  },
};

const GET_WATCH_HISTORY_SCHEMA = {
  name: "get_watch_history",
  description: "Get detailed watch history with session information",
  inputSchema: {
    type: "object" as const,
    properties: {
      limit: { type: "number", description: "Number of sessions to return (default: 500)", default: 500 },
      userId: {
        type: "string",
        description:
          "Filter by specific user ID (optional). If the history endpoint fails, the library fallback " +
          "honours it only when PLEX_TOKEN belongs to the server owner; with a non-owner token, omit it.",
      },
      mediaType: {
        type: "string",
        description: "Filter by media type",
        enum: ["movie", "show", "episode", "all"],
        default: "all",
      },
    },
  },
};

const GET_FULLY_WATCHED_SCHEMA = {
  name: "get_fully_watched",
  description: "Get all fully watched movies and shows from a library",
  inputSchema: {
    type: "object" as const,
    properties: {
      libraryKey: { type: "string", description: "Library section key (optional, searches all if not provided)" },
      mediaType: {
        type: "string",
        description: "Filter by media type (movie, show, all)",
        enum: ["movie", "show", "all"],
        default: "all",
      },
      limit: { type: "number", description: "Number of items to return (default: 500)", default: 500 },
    },
  },
};

const GET_WATCH_STATS_SCHEMA = {
  name: "get_watch_stats",
  description: "Get comprehensive watch statistics (Tautulli-style analytics)",
  inputSchema: {
    type: "object" as const,
    properties: {
      timeRange: { type: "number", description: "Time range in days (default: 30)", default: 30 },
      statType: {
        type: "string",
        description: "Type of statistics to retrieve",
        enum: ["plays", "duration", "users", "libraries", "platforms"],
        default: "plays",
      },
    },
  },
};

const GET_USER_STATS_SCHEMA = {
  name: "get_user_stats",
  description: "Get user-specific watch statistics",
  inputSchema: {
    type: "object" as const,
    properties: {
      timeRange: { type: "number", description: "Time range in days (default: 30)", default: 30 },
    },
  },
};

const GET_LIBRARY_STATS_SCHEMA = {
  name: "get_library_stats",
  description: "Get library-specific statistics",
  inputSchema: {
    type: "object" as const,
    properties: {
      libraryKey: { type: "string", description: "Library section key (optional)" },
    },
  },
};

const GET_POPULAR_CONTENT_SCHEMA = {
  name: "get_popular_content",
  description: "Get most popular content by play count or most recent view",
  inputSchema: {
    type: "object" as const,
    properties: {
      timeRange: { type: "number", description: "Time range in days (default: 30)", default: 30 },
      metric: {
        type: "string",
        description: "Sort by play count (plays) or most recent view (recent). The legacy duration option also sorts by recency.",
        enum: ["plays", "recent", "duration"],
        default: "plays",
      },
      mediaType: {
        type: "string",
        description: "Filter by media type",
        enum: ["movie", "show", "episode", "all"],
        default: "all",
      },
      limit: { type: "number", description: "Number of items to return (default: 50)", default: 50 },
    },
  },
};

/** Core tools shared by both servers (13 tools) */
const UPDATE_METADATA_SCHEMA = {
  name: "update_metadata",
  description: "Update metadata fields for a media item (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      ratingKey: { type: "string", description: "The rating key of the media item to update" },
      title: { type: "string", description: "New title (optional)" },
      sortTitle: { type: "string", description: "New sort title (optional)" },
      originalTitle: { type: "string", description: "New original title (optional)" },
      summary: { type: "string", description: "New summary/description (optional)" },
      year: { type: "number", description: "New year (optional)" },
      contentRating: { type: "string", description: "New content rating (optional)" },
      rating: { type: "number", description: "New user rating (optional)" },
      tagline: { type: "string", description: "New tagline (optional)" },
      studio: { type: "string", description: "New studio (optional)" },
      genres: { type: "array", description: "Replace genres with these tags (optional)", items: { type: "string" } },
      collections: {
        type: "array",
        description: "Replace collections with these tags (optional)",
        items: { type: "string" },
      },
      roles: { type: "array", description: "Replace roles/actors with these tags (optional)", items: { type: "string" } },
      directors: {
        type: "array",
        description: "Replace directors with these tags (optional)",
        items: { type: "string" },
      },
    },
    required: ["ratingKey"],
  },
};

const UPDATE_METADATA_FROM_JSON_SCHEMA = {
  name: "update_metadata_from_json",
  description: "Update metadata from a JSON payload (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      ratingKey: { type: "string", description: "The rating key of the media item to update" },
      metadata: { type: "object", description: "Metadata payload to apply" },
      setPosterFromUrl: {
        type: "boolean",
        description: "Attempt to set poster from metadata.images.posters[0].url",
        default: false,
      },
    },
    required: ["ratingKey", "metadata"],
  },
};

const CREATE_PLAYLIST_SCHEMA = {
  name: "create_playlist",
  description:
    "Create a new Plex playlist (requires PLEX_ENABLE_MUTATIVE_OPS=true). " +
    "For regular playlists, ratingKeys is required — Plex does not support creating empty playlists. " +
    "For smart playlists, set smart=true and provide librarySectionId (and optionally libtype / smartFilter).",
  inputSchema: {
    type: "object" as const,
    properties: {
      title: { type: "string", description: "Playlist title" },
      type: {
        type: "string",
        description: "Playlist type (video, audio, photo) or media type (movie, show, episode, artist, album, track)",
        enum: ["video", "audio", "photo", "movie", "show", "episode", "artist", "album", "track"],
      },
      ratingKeys: {
        type: "array",
        description:
          "Rating keys to seed the playlist with. REQUIRED for non-smart playlists (>=1). " +
          "All items are sent in a single POST, comma-joined in the playlist URI. " +
          "Mutually exclusive with smart=true.",
        items: { type: "string" },
      },
      smart: {
        type: "boolean",
        description: "Create a smart playlist filtered from a library section (default: false)",
        default: false,
      },
      librarySectionId: {
        type: "string",
        description:
          "Smart playlists only: library section ID to filter (e.g. '1'). REQUIRED when smart=true.",
      },
      libtype: {
        type: "string",
        description:
          "Smart playlists only: content type to filter for. Defaults based on playlist type " +
          "(audio->track, video->movie, photo->photo).",
        enum: ["movie", "show", "season", "episode", "artist", "album", "track", "photo", "photoalbum"],
      },
      smartFilter: {
        type: "string",
        description:
          "Smart playlists only: raw Plex filter query string, e.g. " +
          "'genre=Drama&year>=2020&sort=titleSort:asc&limit=100'. Appended to the section URI.",
      },
    },
    required: ["title", "type"],
  },
};

const ADD_TO_PLAYLIST_SCHEMA = {
  name: "add_to_playlist",
  description: "Add a media item to a playlist (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      playlistId: { type: "string", description: "Playlist rating key" },
      ratingKey: { type: "string", description: "Media rating key to add" },
    },
    required: ["playlistId", "ratingKey"],
  },
};

const REMOVE_FROM_PLAYLIST_SCHEMA = {
  name: "remove_from_playlist",
  description: "Remove an item from a playlist (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      playlistId: { type: "string", description: "Playlist rating key" },
      playlistItemId: { type: "string", description: "Playlist item ID to remove" },
    },
    required: ["playlistId", "playlistItemId"],
  },
};

const CLEAR_PLAYLIST_SCHEMA = {
  name: "clear_playlist",
  description: "Clear all items from a playlist (preview unless confirm=true; requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      playlistId: { type: "string", description: "Playlist rating key" },
      confirm: { type: "boolean", description: "Set true to execute clear after preview", default: false },
    },
    required: ["playlistId"],
  },
};

const DELETE_PLAYLIST_SCHEMA = {
  name: "delete_playlist",
  description: "Delete a Plex playlist without deleting the underlying media (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      playlistId: { type: "string", description: "Playlist rating key" },
    },
    required: ["playlistId"],
  },
};

const ADD_TO_WATCHLIST_SCHEMA = {
  name: "add_to_watchlist",
  description: "Add a local or Discover movie or show to the account watchlist (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      ratingKey: { type: "string", description: "Local numeric Plex rating key for a matched movie or show" },
      plexGuid: { type: "string", description: "Global Plex GUID, such as plex://movie/5d77682496b655001fdc7b4e" },
      globalRatingKey: { type: "string", description: "Bare ratingKey from a Plex Discover movie or show" },
    },
    oneOf: [{ required: ["ratingKey"] }, { required: ["plexGuid"] }, { required: ["globalRatingKey"] }],
  },
};

const REMOVE_FROM_WATCHLIST_SCHEMA = {
  name: "remove_from_watchlist",
  description: "Remove a movie or show from the account watchlist by global Plex GUID or local rating key (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      plexGuid: { type: "string", description: "Global Plex GUID returned by get_watchlist, such as plex://movie/abc123" },
      ratingKey: { type: "string", description: "Local numeric Plex rating key; resolved to a global GUID before removal" },
    },
    oneOf: [
      { required: ["plexGuid"], not: { required: ["ratingKey"] } },
      { required: ["ratingKey"], not: { required: ["plexGuid"] } },
    ],
  },
};

const MARK_WATCHED_SCHEMA = {
  name: "mark_watched",
  description: "Mark a Plex media item as watched (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      ratingKey: { type: "string", description: "The local Plex rating key of the media item" },
    },
    required: ["ratingKey"],
  },
};

const MARK_UNWATCHED_SCHEMA = {
  name: "mark_unwatched",
  description: "Mark a Plex media item as unwatched (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      ratingKey: { type: "string", description: "The local Plex rating key of the media item" },
    },
    required: ["ratingKey"],
  },
};

const RATE_MEDIA_SCHEMA = {
  name: "rate_media",
  description: "Set the user's Plex rating for a media item (requires PLEX_ENABLE_MUTATIVE_OPS=true)",
  inputSchema: {
    type: "object" as const,
    properties: {
      ratingKey: { type: "string", description: "The local Plex rating key of the media item" },
      rating: {
        type: "number",
        description: "User rating from 0 to 10",
        minimum: 0,
        maximum: 10,
      },
    },
    required: ["ratingKey", "rating"],
  },
};
export const PLEX_CORE_TOOL_SCHEMAS = [
  GET_LIBRARIES_SCHEMA,
  GET_LIBRARY_ITEMS_SCHEMA,
  EXPORT_LIBRARY_SCHEMA,
  SEARCH_MEDIA_SCHEMA,
  GET_RECENTLY_ADDED_SCHEMA,
  GET_ON_DECK_SCHEMA,
  GET_MEDIA_DETAILS_SCHEMA,
  GET_RATED_ITEMS_SCHEMA,
  GET_EDITABLE_FIELDS_SCHEMA,
  GET_PLAYLIST_ITEMS_SCHEMA,
  GET_PLAYLISTS_SCHEMA,
  GET_WATCHLIST_SCHEMA,
  GET_RECENTLY_WATCHED_SCHEMA,
  GET_WATCH_HISTORY_SCHEMA,
  GET_ACTIVE_SESSIONS_SCHEMA,
];

const GET_RECOMMENDATIONS_SCHEMA = {
  name: "get_recommendations",
  description:
    "Get personalized movie recommendations from your Plex library based on watch history. " +
    "Analyzes genres, directors, and actors you've watched to score unwatched films. " +
    "Supports per-user recommendations for multi-user Plex servers. " +
    "If Trakt is configured, uses your rating profile to further refine scores.",
  inputSchema: {
    type: "object" as const,
    properties: {
      libraryKey: {
        type: "string",
        description: "Library section key (required — use get_libraries to find it)",
      },
      limit: {
        type: "number",
        description: "Number of recommendations to return (default: 10)",
        default: 10,
      },
      userId: {
        type: "string",
        description:
          "Plex account ID for per-user recommendations. Use get_user_stats to find user IDs. " +
          "Only the server owner's PLEX_TOKEN can specify it; omit it to use PLEX_TOKEN's own account.",
      },
    },
    required: ["libraryKey"],
  },
};

/** Extended analytics tools (6 tools) */
const PLEX_EXTENDED_TOOL_SCHEMAS = [
  GET_FULLY_WATCHED_SCHEMA,
  GET_WATCH_STATS_SCHEMA,
  GET_USER_STATS_SCHEMA,
  GET_LIBRARY_STATS_SCHEMA,
  GET_POPULAR_CONTENT_SCHEMA,
  GET_RECOMMENDATIONS_SCHEMA,
];

/** All Plex tool schemas */
/** Mutative tools (12 tools) — registered only when opt-in is enabled */
export const PLEX_MUTATIVE_TOOL_SCHEMAS = [
  UPDATE_METADATA_SCHEMA,
  UPDATE_METADATA_FROM_JSON_SCHEMA,
  CREATE_PLAYLIST_SCHEMA,
  ADD_TO_PLAYLIST_SCHEMA,
  REMOVE_FROM_PLAYLIST_SCHEMA,
  CLEAR_PLAYLIST_SCHEMA,
  DELETE_PLAYLIST_SCHEMA,
  ADD_TO_WATCHLIST_SCHEMA,
  REMOVE_FROM_WATCHLIST_SCHEMA,
  RATE_MEDIA_SCHEMA,
  MARK_WATCHED_SCHEMA,
  MARK_UNWATCHED_SCHEMA,
];
export const PLEX_TOOL_SCHEMAS = [
  ...PLEX_CORE_TOOL_SCHEMAS,
  ...PLEX_EXTENDED_TOOL_SCHEMAS,
];
