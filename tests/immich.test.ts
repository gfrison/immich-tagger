import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError, type BinaryResponse, type HttpClient } from "../src/http.js";
import { createImmichClient, extraPermissionsForActions, missingPermissions, REQUIRED_PERMISSIONS } from "../src/immich.js";

interface Call {
  method: "json" | "binary";
  path: string;
  init?: RequestInit;
}

function capture(
  responder: (path: string, init?: RequestInit) => unknown = () => undefined,
): { http: HttpClient; calls: Call[] } {
  const calls: Call[] = [];
  const http: HttpClient = {
    baseUrl: "http://immich/api",
    async json<T>(path: string, init?: RequestInit): Promise<T> {
      calls.push({ method: "json", path, init });
      return responder(path, init) as T;
    },
    async binary(path: string, init?: RequestInit): Promise<BinaryResponse> {
      calls.push({ method: "binary", path, init });
      return responder(path, init) as BinaryResponse;
    },
  };
  return { http, calls };
}

test("listBuckets uses createdAt ordering and visibility", async () => {
  const { http, calls } = capture(() => [{ timeBucket: "2026-02" }]);
  const client = createImmichClient(http);
  assert.deepEqual(await client.listBuckets({ order: "desc", visibility: "timeline" }), [
    { timeBucket: "2026-02" },
  ]);
  assert.equal(
    calls[0]?.path,
    "/timeline/buckets?orderBy=createdAt&order=desc&visibility=timeline",
  );
});

test("getApiKeyInfo reads the key's own permissions", async () => {
  const { http, calls } = capture(() => ({ id: "k", name: "tagger", permissions: ["asset.read", 1, "asset.view"] }));
  assert.deepEqual(await createImmichClient(http).getApiKeyInfo(), {
    name: "tagger",
    permissions: ["asset.read", "asset.view"],
  });
  assert.equal(calls[0]?.path, "/api-keys/me");
});

test("missingPermissions reports the scopes the tagger needs", () => {
  assert.deepEqual(missingPermissions(["all"]), { required: [], optional: [] });
  assert.deepEqual(missingPermissions(["asset.read"]), {
    required: REQUIRED_PERMISSIONS.filter((permission) => permission !== "asset.read"),
    optional: ["map.search"],
  });
});

test("missingPermissions includes the scopes implied by frame actions", () => {
  const extra = extraPermissionsForActions({ album: true, delete: true });
  assert.deepEqual(extra, ["album.read", "album.create", "albumAsset.create", "asset.delete"]);
  assert.deepEqual(missingPermissions([...REQUIRED_PERMISSIONS, ...extra], extra), {
    required: [],
    optional: ["map.search"],
  });
  assert.deepEqual(missingPermissions([...REQUIRED_PERMISSIONS], extra).required, extra);
  assert.deepEqual(extraPermissionsForActions({}), []);
});

test("listAssets passes the bucket and ordering", async () => {
  const { http, calls } = capture(() => []);
  const client = createImmichClient(http);
  await client.listAssets("2026-02", { order: "asc" });
  assert.equal(calls[0]?.path, "/timeline/bucket?orderBy=createdAt&order=asc&timeBucket=2026-02");
});

test("listAssets reads the parallel-array bucket response", async () => {
  const { http } = capture(() => ({
    id: ["a", "b", "c"],
    isImage: [true, false, true],
    fileCreatedAt: ["2026-02-01T10:00:00Z", "2026-02-01T09:00:00Z", "2026-02-01T08:00:00Z"],
    isTrashed: [false, false, true],
  }));
  assert.deepEqual(await createImmichClient(http).listAssets("2026-02-01", { order: "desc" }), [
    { id: "a", type: "IMAGE", fileCreatedAt: "2026-02-01T10:00:00Z" },
    { id: "b", type: "VIDEO", fileCreatedAt: "2026-02-01T09:00:00Z" },
  ]);
});

test("timeline calls reject a response that is neither a list nor a bucket", async () => {
  const { http } = capture(() => ({ message: "nope" }));
  const client = createImmichClient(http);
  await assert.rejects(() => client.listAssets("2026-02-01", { order: "desc" }), /unexpected/);
  await assert.rejects(() => client.listBuckets({ order: "desc" }), /unexpected/);
});

test("getThumbnail requests binary data with the size", async () => {
  const { http, calls } = capture(() => ({ data: Buffer.from("x"), contentType: "image/webp", status: 200 }));
  const client = createImmichClient(http);
  const result = await client.getThumbnail("asset id", "preview");
  assert.deepEqual(result, { data: Buffer.from("x"), contentType: "image/webp" });
  assert.equal(calls[0]?.method, "binary");
  assert.equal(calls[0]?.path, "/assets/asset%20id/thumbnail?size=preview");
});

test("getMetadata returns the value, undefined on 404, and rethrows other errors", async () => {
  const found = capture(() => ({ key: "k", value: 2 }));
  assert.equal(await createImmichClient(found.http).getMetadata("a", "immich-tagger:version"), 2);
  assert.equal(found.calls[0]?.path, "/assets/a/metadata/immich-tagger%3Aversion");

  const missing = capture(() => {
    throw new HttpError("not found", 404, "http://x", "{}");
  });
  assert.equal(await createImmichClient(missing.http).getMetadata("a", "k"), undefined);

  // Immich 4 answers an unknown metadata key with 400 rather than 404.
  const missingV4 = capture(() => {
    throw new HttpError(
      "bad request",
      400,
      "http://x",
      '{"message":"Metadata with key \\"k\\" not found for asset with id \\"a\\""}',
    );
  });
  assert.equal(await createImmichClient(missingV4.http).getMetadata("a", "k"), undefined);

  const invalid = capture(() => {
    throw new HttpError("bad request", 400, "http://x", '{"message":"Validation failed","errors":[]}');
  });
  await assert.rejects(() => createImmichClient(invalid.http).getMetadata("a", "k"), HttpError);

  const broken = capture(() => {
    throw new HttpError("server error", 500, "http://x", "{}");
  });
  await assert.rejects(() => createImmichClient(broken.http).getMetadata("a", "k"), HttpError);
});

test("setMetadata sends an items array", async () => {
  const { http, calls } = capture(() => []);
  await createImmichClient(http).setMetadata("a", "immich-tagger:version", { version: 2 });
  assert.equal(calls[0]?.path, "/assets/a/metadata");
  assert.equal(calls[0]?.init?.method, "PUT");
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    items: [{ key: "immich-tagger:version", value: { version: 2 } }],
  });
});

test("updateDescription and getAsset hit the asset endpoint", async () => {
  const { http, calls } = capture(() => ({ id: "a", type: "IMAGE", fileCreatedAt: "x" }));
  const client = createImmichClient(http);
  await client.updateDescription("a", "hello");
  await client.getAsset("a");
  assert.equal(calls[0]?.path, "/assets/a");
  assert.equal(calls[0]?.init?.method, "PATCH");
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { description: "hello" });
  assert.equal(calls[1]?.path, "/assets/a");
});

test("tag endpoints list, create and attach", async () => {
  const { http, calls } = capture((path, init) => {
    if (path === "/tags" && init?.method === "POST") {
      return { id: "t2", name: "park" };
    }
    if (path === "/tags") {
      return [{ id: "t1", name: "dog" }];
    }
    if (path === "/tags/assets") {
      return [{ id: "a", success: true }];
    }
    return undefined;
  });
  const client = createImmichClient(http);
  assert.deepEqual(await client.listTags(), [{ id: "t1", name: "dog" }]);
  assert.deepEqual(await client.createTag("park"), { id: "t2", name: "park" });
  await client.tagAssets("a", ["t1", "t2"]);
  assert.equal(calls[1]?.path, "/tags");
  assert.equal(calls[1]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), { name: "park" });
  assert.equal(calls[2]?.path, "/tags/assets");
  assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), { assetIds: ["a"], tagIds: ["t1", "t2"] });

  const before = calls.length;
  await client.tagAssets("a", []);
  assert.equal(calls.length, before);
});

test("tagAssets throws when Immich reports a failed tag", async () => {
  const { http } = capture(() => [{ id: "a", success: false, error: "nope" }]);
  await assert.rejects(() => createImmichClient(http).tagAssets("a", ["t1"]), /tagging failed.*nope/);
});

test("tagAssets ignores per-item duplicate and already-exists results", async () => {
  for (const error of ["duplicate", "Asset already has this tag", "tag already exists"]) {
    const { http } = capture(() => [{ id: "a", success: false, error }]);
    await createImmichClient(http).tagAssets("a", ["t1"]);
  }
});

test("tagAssets ignores an HTTP-level already-exists error and rethrows others", async () => {
  const conflict = capture(() => {
    throw new HttpError("conflict", 409, "http://x", "{}");
  });
  await createImmichClient(conflict.http).tagAssets("a", ["t1"]);

  const badRequest = capture(() => {
    throw new HttpError("bad request", 400, "http://x", "A tag with that name already exists");
  });
  await createImmichClient(badRequest.http).tagAssets("a", ["t1"]);

  const other = capture(() => {
    throw new HttpError("bad request", 400, "http://x", "tag id is not valid");
  });
  await assert.rejects(() => createImmichClient(other.http).tagAssets("a", ["t1"]), HttpError);
});

test("reverseGeocode passes coordinates", async () => {
  const { http, calls } = capture(() => [{ city: "Milan", country: "Italy" }]);
  const result = await createImmichClient(http).reverseGeocode(45.46, 9.19);
  assert.deepEqual(result, [{ city: "Milan", country: "Italy" }]);
  assert.equal(calls[0]?.path, "/map/reverse-geocode?lat=45.46&lon=9.19");
});

test("album endpoints list, create and add assets", async () => {
  const { http, calls } = capture((path, init) => {
    if (path === "/albums" && init?.method === "POST") {
      return { id: "al-2", albumName: "art" };
    }
    if (path === "/albums") {
      return [{ id: "al-1", albumName: "dog" }];
    }
    if (path === "/albums/al-2/assets") {
      return [{ id: "a", success: true }];
    }
    return undefined;
  });
  const client = createImmichClient(http);
  assert.deepEqual(await client.listAlbums(), [{ id: "al-1", albumName: "dog" }]);
  assert.deepEqual(await client.createAlbum("art"), { id: "al-2", albumName: "art" });
  await client.addAssetsToAlbum("al-2", ["a"]);
  assert.equal(calls[1]?.path, "/albums");
  assert.equal(calls[1]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), { albumName: "art" });
  assert.equal(calls[2]?.path, "/albums/al-2/assets");
  assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), { ids: ["a"] });

  const before = calls.length;
  await client.addAssetsToAlbum("al-2", []);
  assert.equal(calls.length, before);
});

test("addAssetsToAlbum throws when Immich reports a failure", async () => {
  const { http } = capture(() => [{ id: "a", success: false, error: "nope" }]);
  await assert.rejects(() => createImmichClient(http).addAssetsToAlbum("al-1", ["a"]), /adding to album.*nope/);
});

test("addAssetsToAlbum ignores the duplicate result of an asset already in the album", async () => {
  // The live server answers a re-add with 200 and this exact per-item shape.
  const { http } = capture(() => [{ id: "a", success: false, error: "duplicate" }]);
  await createImmichClient(http).addAssetsToAlbum("al-1", ["a"]);
});

test("addAssetsToAlbum ignores an HTTP-level already-exists error and rethrows others", async () => {
  const conflict = capture(() => {
    throw new HttpError("conflict", 409, "http://x", "{}");
  });
  await createImmichClient(conflict.http).addAssetsToAlbum("al-1", ["a"]);

  const badRequest = capture(() => {
    throw new HttpError("bad request", 400, "http://x", '{"message":"Asset already in album"}');
  });
  await createImmichClient(badRequest.http).addAssetsToAlbum("al-1", ["a"]);

  const other = capture(() => {
    throw new HttpError("bad request", 400, "http://x", '{"message":"album not found"}');
  });
  await assert.rejects(() => createImmichClient(other.http).addAssetsToAlbum("al-1", ["a"]), HttpError);
});

test("archive and trash use the bulk asset endpoints", async () => {
  const { http, calls } = capture(() => []);
  const client = createImmichClient(http);
  await client.archiveAsset("a");
  await client.trashAsset("a");
  assert.equal(calls[0]?.path, "/assets");
  assert.equal(calls[0]?.init?.method, "PUT");
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { ids: ["a"], visibility: "archive" });
  assert.equal(calls[1]?.path, "/assets");
  assert.equal(calls[1]?.init?.method, "DELETE");
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), { ids: ["a"] });
});
