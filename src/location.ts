import type { Asset, ImmichClient } from "./immich.js";
import type { Logger } from "./logger.js";

export interface ResolvedLocation {
  city?: string | undefined;
  state?: string | undefined;
  country?: string | undefined;
  latitude?: number | undefined;
  longitude?: number | undefined;
  source: "exif" | "geocode";
}

function clean(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

export function extractExifLocation(asset: Asset): ResolvedLocation | undefined {
  const exif = asset.exifInfo;
  if (!exif) {
    return undefined;
  }
  const latitude = typeof exif.latitude === "number" ? exif.latitude : undefined;
  const longitude = typeof exif.longitude === "number" ? exif.longitude : undefined;
  const city = clean(exif.city);
  const state = clean(exif.state);
  const country = clean(exif.country);
  if (latitude === undefined && longitude === undefined && !city && !state && !country) {
    return undefined;
  }
  return { city, state, country, latitude, longitude, source: "exif" };
}

export function formatLocation(location: ResolvedLocation | null | undefined): string | undefined {
  if (!location) {
    return undefined;
  }
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const part of [location.city, location.state, location.country]) {
    const value = clean(part);
    if (value && !seen.has(value.toLowerCase())) {
      seen.add(value.toLowerCase());
      parts.push(value);
    }
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

export class LocationResolver {
  private readonly cache = new Map<string, ResolvedLocation | null>();
  private warned = false;

  constructor(
    private readonly immich: Pick<ImmichClient, "reverseGeocode">,
    private readonly logger: Logger,
  ) {}

  async resolve(asset: Asset): Promise<ResolvedLocation | null> {
    const exif = extractExifLocation(asset);
    if (exif && (exif.city || exif.state || exif.country)) {
      return exif;
    }
    if (!exif || exif.latitude === undefined || exif.longitude === undefined) {
      return exif ?? null;
    }

    const key = `${exif.latitude.toFixed(4)},${exif.longitude.toFixed(4)}`;
    if (this.cache.has(key)) {
      return this.cache.get(key) ?? null;
    }

    try {
      const results = await this.immich.reverseGeocode(exif.latitude, exif.longitude);
      const first = results[0];
      const resolved: ResolvedLocation | null = first
        ? {
            city: clean(first.city),
            state: clean(first.state),
            country: clean(first.country),
            latitude: exif.latitude,
            longitude: exif.longitude,
            source: "geocode",
          }
        : null;
      this.cache.set(key, resolved);
      return resolved;
    } catch (error) {
      if (!this.warned) {
        this.warned = true;
        this.logger.warn(`reverse geocoding failed (continuing without location): ${(error as Error).message}`);
      }
      this.cache.set(key, null);
      return null;
    }
  }
}
