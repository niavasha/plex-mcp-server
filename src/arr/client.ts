/**
 * Sonarr/Radarr API Clients
 * Base class with shared auth/error handling, subclasses for service-specific endpoints.
 */

import axios, { AxiosInstance, AxiosError } from "axios";
import {
  ArrConfig,
  ArrSystemStatus,
  ArrQualityProfile,
  ArrRootFolder,
  ArrTag,
  ArrQueueResponse,
  SonarrSeries,
  SonarrSearchResult,
  SonarrCalendarEntry,
  SonarrMissingResponse,
  SonarrAddSeriesRequest,
  RadarrMovie,
  RadarrSearchResult,
  RadarrCalendarEntry,
  RadarrMissingResponse,
  RadarrAddMovieRequest,
} from "./types.js";
import {
  ARR_API_TIMEOUT,
  ARR_LARGE_REQUEST_TIMEOUT,
  ARR_DEFAULT_PAGE_SIZE,
  ARR_CALENDAR_DAYS_PAST,
  ARR_CALENDAR_DAYS_FUTURE,
} from "./constants.js";

/**
 * Sonarr v4 / Radarr v5 may wrap list endpoints in { records: [...] } or similar.
 * This extracts the array regardless of shape.
 */
function ensureArray<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    // Try common wrapper keys: records, items, data
    for (const key of ["records", "items", "data"]) {
      if (Array.isArray(obj[key])) return obj[key] as T[];
    }
    // Last resort: find the first array property
    for (const value of Object.values(obj)) {
      if (Array.isArray(value)) return value as T[];
    }
  }
  throw new Error(`Expected array from API but got ${typeof data}`);
}

const isOkOrNotFound = (status: number): boolean => (status >= 200 && status < 300) || status === 404;

class ArrClient {
  protected http: AxiosInstance;

  constructor(protected config: ArrConfig, protected serviceName: string) {
    const baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.http = axios.create({
      baseURL: `${baseUrl}/api/v3`,
      timeout: ARR_API_TIMEOUT,
      headers: { "X-Api-Key": config.apiKey },
    });

    this.http.interceptors.response.use(undefined, (error: AxiosError) => {
      if (error.response?.status === 401) {
        throw new Error(`${this.serviceName}: Invalid API key`);
      }
      if (error.code === "ECONNREFUSED") {
        throw new Error(
          `${this.serviceName}: Connection refused at ${config.baseUrl} — is the service running?`
        );
      }
      if (error.response?.status === 404) {
        throw new Error(
          `${this.serviceName}: Endpoint not found — check URL and API version`
        );
      }
      // Strip sensitive data from axios error before re-throwing
      if (error.response?.data) {
        const message = typeof error.response.data === 'string'
          ? error.response.data
          : (error.response.data as Record<string, unknown>)?.message || JSON.stringify(error.response.data);
        throw new Error(`${this.serviceName}: ${error.response.status} ${message}`);
      }
      if (error.message) {
        throw new Error(`${this.serviceName}: ${error.message}`);
      }
      throw error;
    });
  }

  async getSystemStatus(): Promise<ArrSystemStatus> {
    const { data } = await this.http.get<ArrSystemStatus>("/system/status");
    return data;
  }

  async getQualityProfiles(): Promise<ArrQualityProfile[]> {
    const { data } = await this.http.get<ArrQualityProfile[]>("/qualityprofile");
    return data;
  }

  async getRootFolders(): Promise<ArrRootFolder[]> {
    const { data } = await this.http.get<ArrRootFolder[]>("/rootfolder");
    return data;
  }

  async getTags(): Promise<ArrTag[]> {
    const { data } = await this.http.get<ArrTag[]>("/tag");
    return data;
  }

  async createTag(label: string): Promise<ArrTag> {
    const { data } = await this.http.post<ArrTag>("/tag", { label });
    return data;
  }

  async updateTag(id: number, label: string): Promise<ArrTag> {
    const { data } = await this.http.put<ArrTag>(`/tag/${id}`, { id, label });
    return data;
  }

  async deleteTag(id: number): Promise<void> {
    await this.http.delete(`/tag/${id}`);
  }

  async getQueue(page = 1, pageSize = ARR_DEFAULT_PAGE_SIZE): Promise<ArrQueueResponse> {
    const { data } = await this.http.get<ArrQueueResponse>("/queue", {
      params: { page, pageSize, includeUnknownSeriesItems: true },
    });
    return data;
  }

  async testConnection(): Promise<{ success: boolean; status?: ArrSystemStatus; error?: string }> {
    try {
      const status = await this.getSystemStatus();
      return { success: true, status };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export class SonarrClient extends ArrClient {
  constructor(config: ArrConfig) {
    super(config, "Sonarr");
  }

  async getSeries(): Promise<SonarrSeries[]> {
    const { data } = await this.http.get("/series", {
      timeout: ARR_LARGE_REQUEST_TIMEOUT,
    });
    return ensureArray(data);
  }

  /** Resolves to null for an unknown ID; the 404 would otherwise surface as "Endpoint not found". */
  async getSeriesById(id: number): Promise<SonarrSeries | null> {
    const { data, status } = await this.http.get<SonarrSeries>(`/series/${id}`, { validateStatus: isOkOrNotFound });
    return status === 404 ? null : data;
  }

  async searchSeries(query: string): Promise<SonarrSearchResult[]> {
    const { data } = await this.http.get("/series/lookup", {
      params: { term: query },
    });
    return ensureArray(data);
  }

  async addSeries(request: SonarrAddSeriesRequest): Promise<SonarrSeries> {
    const { data } = await this.http.post<SonarrSeries>("/series", request);
    return data;
  }

  async deleteSeries(id: number, deleteFiles: boolean, addImportListExclusion: boolean): Promise<void> {
    await this.http.delete(`/series/${id}`, { params: { deleteFiles, addImportListExclusion } });
  }

  async getMissing(page = 1, pageSize = ARR_DEFAULT_PAGE_SIZE): Promise<SonarrMissingResponse> {
    const { data } = await this.http.get<SonarrMissingResponse>("/wanted/missing", {
      params: { page, pageSize, sortKey: "airDateUtc", sortDirection: "descending" },
    });
    return data;
  }

  async getCalendar(startDate?: string, endDate?: string): Promise<SonarrCalendarEntry[]> {
    const start = startDate || new Date(Date.now() - ARR_CALENDAR_DAYS_PAST * 86400000).toISOString().split("T")[0];
    const end = endDate || new Date(Date.now() + ARR_CALENDAR_DAYS_FUTURE * 86400000).toISOString().split("T")[0];
    const { data } = await this.http.get("/calendar", {
      params: { start, end, unmonitored: false, includeSeries: true },
    });
    return ensureArray(data);
  }

  async triggerSeriesSearch(seriesId: number): Promise<{ id: number }> {
    const { data } = await this.http.post<{ id: number }>("/command", {
      name: "SeriesSearch",
      seriesId,
    });
    return data;
  }

  async triggerMissingSearch(): Promise<{ id: number }> {
    const { data } = await this.http.post<{ id: number }>("/command", {
      name: "MissingEpisodeSearch",
    });
    return data;
  }
}

export class RadarrClient extends ArrClient {
  constructor(config: ArrConfig) {
    super(config, "Radarr");
  }

  async getMovies(): Promise<RadarrMovie[]> {
    const { data } = await this.http.get("/movie", {
      timeout: ARR_LARGE_REQUEST_TIMEOUT,
    });
    return ensureArray(data);
  }

  /** Resolves to null for an unknown ID; the 404 would otherwise surface as "Endpoint not found". */
  async getMovieById(id: number): Promise<RadarrMovie | null> {
    const { data, status } = await this.http.get<RadarrMovie>(`/movie/${id}`, { validateStatus: isOkOrNotFound });
    return status === 404 ? null : data;
  }

  async searchMovies(query: string): Promise<RadarrSearchResult[]> {
    const { data } = await this.http.get("/movie/lookup", {
      params: { term: query },
    });
    return ensureArray(data);
  }

  async addMovie(request: RadarrAddMovieRequest): Promise<RadarrMovie> {
    const { data } = await this.http.post<RadarrMovie>("/movie", request);
    return data;
  }

  async deleteMovie(id: number, deleteFiles: boolean, addImportListExclusion: boolean): Promise<void> {
    // Radarr's API names this query parameter addImportExclusion.
    await this.http.delete(`/movie/${id}`, { params: { deleteFiles, addImportExclusion: addImportListExclusion } });
  }

  async getMissing(page = 1, pageSize = ARR_DEFAULT_PAGE_SIZE): Promise<RadarrMissingResponse> {
    const { data } = await this.http.get<RadarrMissingResponse>("/wanted/missing", {
      params: { page, pageSize, sortKey: "digitalRelease", sortDirection: "descending" },
    });
    return data;
  }

  async getCalendar(startDate?: string, endDate?: string): Promise<RadarrCalendarEntry[]> {
    const start = startDate || new Date(Date.now() - ARR_CALENDAR_DAYS_PAST * 86400000).toISOString().split("T")[0];
    const end = endDate || new Date(Date.now() + ARR_CALENDAR_DAYS_FUTURE * 86400000).toISOString().split("T")[0];
    const { data } = await this.http.get("/calendar", {
      params: { start, end, unmonitored: false },
    });
    return ensureArray(data);
  }

  async triggerMovieSearch(movieId: number): Promise<{ id: number }> {
    const { data } = await this.http.post<{ id: number }>("/command", {
      name: "MoviesSearch",
      movieIds: [movieId],
    });
    return data;
  }

  async triggerMissingSearch(): Promise<{ id: number }> {
    const { data } = await this.http.post<{ id: number }>("/command", {
      name: "MissingMoviesSearch",
    });
    return data;
  }
}
