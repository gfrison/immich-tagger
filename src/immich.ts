import { isDuplicateError, isNotFound, type HttpClient } from "./http.js";
import type { AssetVisibility, ThumbnailSize } from "./config.js";

export type AssetType = "IMAGE" | "VIDEO" | "AUDIO" | "OTHER" | string;

export interface ExifInfo {
  latitude?: number | null;
  longitude?: number | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  description?: string | null;
  [key: string]: unknown;
}

export interface TagDto {
  id: string;
  name: string;
  value?: string;
  parentId?: string | null;
  color?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface AlbumDto {
  id: string;
  albumName: string;
  [key: string]: unknown;
}

export interface Asset {
  id: string;
  type: AssetType;
  originalFileName?: string;
  fileCreatedAt: string;
  description?: string | null;
  exifInfo?: ExifInfo | null;
  tags?: TagDto[];
  [key: string]: unknown;
}

export interface TimeBucketDto {
  timeBucket: string;
  count?: number;
}

export interface AssetMetadataDto {
  key: string;
  value: unknown;
  updatedAt?: string;
}

export interface MapReverseGeocodeDto {
  city?: string | null;
  state?: string | null;
  country?: string | null;
  name?: string | null;
  [key: string]: unknown;
}

export interface TimelineQuery {
  order: "asc" | "desc";
  visibility?: AssetVisibility | undefined;
}

export interface ApiKeyInfo {
  name: string | undefined;
  permissions: string[];
}

/** What the tagger calls, and the Immich 4 API key scope each call needs. */
export const REQUIRED_PERMISSIONS = [
  "asset.read", // timeline buckets, asset lookup, metadata lookup
  "asset.view", // thumbnails
  "asset.update", // description and version marker writes
  "tag.read",
  "tag.create",
  "tag.asset",
] as const;

/** Without these the run still works, with less context. */
export const OPTIONAL_PERMISSIONS = ["map.search"] as const;

/** Extra scopes needed only when a frame uses these actions. */
export const FRAME_ACTION_PERMISSIONS = {
  album: ["album.read", "album.create", "albumAsset.create"],
  delete: ["asset.delete"],
} as const;

/** The extra scopes implied by the configured frame actions. */
export function extraPermissionsForActions(actions: {
  album?: boolean;
  delete?: boolean;
}): string[] {
  const extra: string[] = [];
  if (actions.album) {
    extra.push(...FRAME_ACTION_PERMISSIONS.album);
  }
  if (actions.delete) {
    extra.push(...FRAME_ACTION_PERMISSIONS.delete);
  }
  return [...new Set(extra)];
}

export function missingPermissions(
  permissions: string[],
  extraRequired: string[] = [],
): { required: string[]; optional: string[] } {
  const granted = new Set(permissions.map((permission) => permission.trim().toLowerCase()));
  if (granted.has("all")) {
    return { required: [], optional: [] };
  }
  const required = [...new Set([...REQUIRED_PERMISSIONS, ...extraRequired])];
  return {
    required: required.filter((permission) => !granted.has(permission.toLowerCase())),
    optional: OPTIONAL_PERMISSIONS.filter((permission) => !granted.has(permission.toLowerCase())),
  };
}

export interface ImmichClient {
  getApiKeyInfo(): Promise<ApiKeyInfo>;
  listBuckets(query: TimelineQuery): Promise<TimeBucketDto[]>;
  listAssets(timeBucket: string, query: TimelineQuery): Promise<Asset[]>;
  getThumbnail(id: string, size: ThumbnailSize): Promise<{ data: Buffer; contentType: string }>;
  getMetadata(id: string, key: string): Promise<unknown | undefined>;
  setMetadata(id: string, key: string, value: unknown): Promise<void>;
  updateDescription(id: string, description: string): Promise<void>;
  getAsset(id: string): Promise<Asset>;
  listTags(): Promise<TagDto[]>;
  createTag(name: string): Promise<TagDto>;
  tagAssets(assetId: string, tagIds: string[]): Promise<void>;
  listAlbums(): Promise<AlbumDto[]>;
  createAlbum(name: string): Promise<AlbumDto>;
  addAssetsToAlbum(albumId: string, assetIds: string[]): Promise<void>;
  archiveAsset(id: string): Promise<void>;
  trashAsset(id: string): Promise<void>;
  reverseGeocode(latitude: number, longitude: number): Promise<MapReverseGeocodeDto[]>;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

/**
 * Immich 4 returns a time bucket as parallel arrays (one entry per asset)
 * instead of a list of asset objects. Only the fields the runner needs before
 * it re-reads the full asset are reconstructed.
 */
interface TimeBucketAssetsDto {
  id?: unknown;
  isImage?: unknown;
  fileCreatedAt?: unknown;
  isTrashed?: unknown;
}

function preview(value: unknown): string {
  if (typeof value === "string") {
    return value.slice(0, 200);
  }
  try {
    return JSON.stringify(value)?.slice(0, 200) ?? String(value);
  } catch {
    return String(value);
  }
}

function at<T>(values: unknown, index: number): T | undefined {
  return Array.isArray(values) ? (values[index] as T | undefined) : undefined;
}

function bucketAssets(payload: unknown): Asset[] {
  if (Array.isArray(payload)) {
    return payload as Asset[];
  }
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as TimeBucketAssetsDto).id)) {
    throw new Error(`unexpected /timeline/bucket response: ${preview(payload)}`);
  }
  const bucket = payload as TimeBucketAssetsDto;
  const assets: Asset[] = [];
  for (let i = 0; i < (bucket.id as unknown[]).length; i += 1) {
    const id = (bucket.id as unknown[])[i];
    if (typeof id !== "string" || at<boolean>(bucket.isTrashed, i) === true) {
      continue;
    }
    assets.push({
      id,
      // The bucket only reports whether the asset is an image; anything else is
      // treated as a video, and the runner re-reads the asset before writing.
      type: at<boolean>(bucket.isImage, i) === false ? "VIDEO" : "IMAGE",
      fileCreatedAt: at<string>(bucket.fileCreatedAt, i) ?? "",
    });
  }
  return assets;
}

function timelineQuery(query: TimelineQuery): string {
  const params = new URLSearchParams({ orderBy: "createdAt", order: query.order });
  if (query.visibility) {
    params.set("visibility", query.visibility);
  }
  return params.toString();
}

interface BulkIdResponseDto {
  id?: string;
  success?: boolean;
  error?: string;
}

/**
 * A per-item "duplicate" or "already exists" message means the membership or
 * the tag is already there. Verified against the live server: re-adding an
 * asset to an album it is in answers 200 with {"success":false,"error":"duplicate"},
 * which must not fail the pipeline.
 */
function isDuplicateMessage(message: unknown): boolean {
  const text = String(message ?? "").toLowerCase();
  return text.includes("duplicate") || text.includes("already");
}

export function createImmichClient(http: HttpClient): ImmichClient {
  return {
    async getApiKeyInfo() {
      const key = await http.json<{ name?: unknown; permissions?: unknown }>("/api-keys/me");
      return {
        name: typeof key?.name === "string" ? key.name : undefined,
        permissions: Array.isArray(key?.permissions)
          ? key.permissions.filter((permission): permission is string => typeof permission === "string")
          : [],
      };
    },

    async listBuckets(query) {
      const buckets = await http.json<unknown>(`/timeline/buckets?${timelineQuery(query)}`);
      if (!Array.isArray(buckets)) {
        throw new Error(`unexpected /timeline/buckets response: ${preview(buckets)}`);
      }
      return buckets as TimeBucketDto[];
    },

    async listAssets(timeBucket, query) {
      const params = new URLSearchParams(timelineQuery(query));
      params.set("timeBucket", timeBucket);
      return bucketAssets(await http.json<unknown>(`/timeline/bucket?${params.toString()}`));
    },

    async getThumbnail(id, size) {
      const response = await http.binary(`/assets/${encodeURIComponent(id)}/thumbnail?size=${size}`);
      return { data: response.data, contentType: response.contentType };
    },

    async getMetadata(id, key) {
      try {
        const metadata = await http.json<AssetMetadataDto>(
          `/assets/${encodeURIComponent(id)}/metadata/${encodeURIComponent(key)}`,
        );
        return metadata?.value;
      } catch (error) {
        if (isNotFound(error)) {
          return undefined;
        }
        throw error;
      }
    },

    async setMetadata(id, key, value) {
      await http.json<unknown>(
        `/assets/${encodeURIComponent(id)}/metadata`,
        jsonInit("PUT", { items: [{ key, value }] }),
      );
    },

    async updateDescription(id, description) {
      await http.json<unknown>(`/assets/${encodeURIComponent(id)}`, jsonInit("PATCH", { description }));
    },

    async getAsset(id) {
      return http.json<Asset>(`/assets/${encodeURIComponent(id)}`);
    },

    async listTags() {
      const tags = await http.json<TagDto[]>("/tags");
      return Array.isArray(tags) ? tags : [];
    },

    async createTag(name) {
      return http.json<TagDto>("/tags", jsonInit("POST", { name }));
    },

    async tagAssets(assetId, tagIds) {
      if (tagIds.length === 0) {
        return;
      }
      let results: BulkIdResponseDto[] | undefined;
      try {
        results = await http.json<BulkIdResponseDto[] | undefined>(
          "/tags/assets",
          jsonInit("PUT", { assetIds: [assetId], tagIds }),
        );
      } catch (error) {
        // The asset already has the tag(s): a no-op, not a pipeline failure.
        if (isDuplicateError(error)) {
          return;
        }
        throw error;
      }
      if (Array.isArray(results)) {
        const failure = results.find(
          (result) =>
            result &&
            (result.success === false || result.error) &&
            !isDuplicateMessage(result.error),
        );
        if (failure) {
          throw new Error(`tagging failed for asset ${assetId}: ${failure.error ?? "unknown error"}`);
        }
      }
    },

    async listAlbums() {
      const albums = await http.json<AlbumDto[]>("/albums");
      return Array.isArray(albums) ? albums : [];
    },

    async createAlbum(name) {
      return http.json<AlbumDto>("/albums", jsonInit("POST", { albumName: name }));
    },

    async addAssetsToAlbum(albumId, assetIds) {
      if (assetIds.length === 0) {
        return;
      }
      let results: BulkIdResponseDto[] | undefined;
      try {
        results = await http.json<BulkIdResponseDto[] | undefined>(
          `/albums/${encodeURIComponent(albumId)}/assets`,
          jsonInit("PUT", { ids: assetIds }),
        );
      } catch (error) {
        // The asset is already in the album: a no-op, not a pipeline failure.
        if (isDuplicateError(error)) {
          return;
        }
        throw error;
      }
      if (Array.isArray(results)) {
        // Immich 4 answers a re-add with 200 and {"success":false,"error":"duplicate"}.
        const failure = results.find(
          (result) =>
            result &&
            (result.success === false || result.error) &&
            !isDuplicateMessage(result.error),
        );
        if (failure) {
          throw new Error(
            `adding to album ${albumId} failed for asset ${assetIds[0]}: ${failure.error ?? "unknown error"}`,
          );
        }
      }
    },

    async archiveAsset(id) {
      await http.json<unknown>("/assets", jsonInit("PUT", { ids: [id], visibility: "archive" }));
    },

    async trashAsset(id) {
      // No force flag: Immich moves the asset to the trash, it is not erased.
      await http.json<unknown>("/assets", jsonInit("DELETE", { ids: [id] }));
    },

    async reverseGeocode(latitude, longitude) {
      const params = new URLSearchParams({ lat: String(latitude), lon: String(longitude) });
      const results = await http.json<MapReverseGeocodeDto[]>(`/map/reverse-geocode?${params.toString()}`);
      return Array.isArray(results) ? results : [];
    },
  };
}
