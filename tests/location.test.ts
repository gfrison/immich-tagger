import assert from "node:assert/strict";
import { test } from "node:test";
import type { Asset, ImmichClient } from "../src/immich.js";
import { LocationResolver, extractExifLocation, formatLocation } from "../src/location.js";
import { silentLogger } from "./helpers.js";

function asset(exifInfo: Asset["exifInfo"]): Asset {
  return { id: "asset-1", type: "IMAGE", fileCreatedAt: "2026-01-01T00:00:00Z", exifInfo };
}

function geocoder(result: Array<Record<string, unknown>> | Error, calls: Array<[number, number]> = []): Pick<ImmichClient, "reverseGeocode"> {
  return {
    async reverseGeocode(latitude, longitude) {
      calls.push([latitude, longitude]);
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
  };
}

test("extractExifLocation returns coordinates and names", () => {
  const location = extractExifLocation(
    asset({ latitude: 45.46, longitude: 9.19, city: "Milan", state: "Lombardy", country: "Italy" }),
  );
  assert.deepEqual(location, {
    city: "Milan",
    state: "Lombardy",
    country: "Italy",
    latitude: 45.46,
    longitude: 9.19,
    source: "exif",
  });
});

test("extractExifLocation ignores blanks and returns undefined when empty", () => {
  assert.equal(extractExifLocation(asset({ city: "  ", country: null })), undefined);
  assert.equal(extractExifLocation(asset(null)), undefined);
});

test("formatLocation joins unique non-empty parts", () => {
  assert.equal(
    formatLocation({ city: "Milan", state: "Lombardy", country: "Italy", source: "geocode" }),
    "Milan, Lombardy, Italy",
  );
  assert.equal(formatLocation({ city: "Milan", country: "Milan", source: "exif" }), "Milan");
  assert.equal(formatLocation({ source: "exif" }), undefined);
  assert.equal(formatLocation(null), undefined);
});

test("resolve prefers EXIF names and does not geocode", async () => {
  const calls: Array<[number, number]> = [];
  const resolver = new LocationResolver(geocoder([], calls), silentLogger);
  const location = await resolver.resolve(asset({ latitude: 1, longitude: 2, city: "Rome", country: "Italy" }));
  assert.equal(location?.city, "Rome");
  assert.equal(calls.length, 0);
});

test("resolve geocodes coordinates-only assets and caches by rounded coordinate", async () => {
  const calls: Array<[number, number]> = [];
  const resolver = new LocationResolver(geocoder([{ city: "Paris", state: "Ile-de-France", country: "France" }], calls), silentLogger);
  const first = await resolver.resolve(asset({ latitude: 48.85661, longitude: 2.35222 }));
  const second = await resolver.resolve(asset({ latitude: 48.85662, longitude: 2.35223 }));
  assert.deepEqual({ city: first?.city, country: first?.country }, { city: "Paris", country: "France" });
  assert.equal(second?.city, "Paris");
  assert.equal(calls.length, 1);
});

test("resolve caches an empty geocode result", async () => {
  const calls: Array<[number, number]> = [];
  const resolver = new LocationResolver(geocoder([], calls), silentLogger);
  assert.equal(await resolver.resolve(asset({ latitude: 1, longitude: 2 })), null);
  assert.equal(await resolver.resolve(asset({ latitude: 1, longitude: 2 })), null);
  assert.equal(calls.length, 1);
});

test("resolve degrades gracefully and warns once when geocoding fails", async () => {
  const warnings: string[] = [];
  const resolver = new LocationResolver(geocoder(new Error("403 forbidden")), {
    ...silentLogger,
    warn: (message) => warnings.push(message),
  });
  assert.equal(await resolver.resolve(asset({ latitude: 1, longitude: 2 })), null);
  assert.equal(await resolver.resolve(asset({ latitude: 3, longitude: 4 })), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /reverse geocoding failed/);
});

test("resolve returns null when there is no EXIF location", async () => {
  const resolver = new LocationResolver(geocoder([]), silentLogger);
  assert.equal(await resolver.resolve(asset({})), null);
});
