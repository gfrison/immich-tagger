import assert from "node:assert/strict";
import { test } from "node:test";
import { AlbumResolver } from "../src/albums.js";
import { HttpError } from "../src/http.js";
import type { AlbumDto, ImmichClient } from "../src/immich.js";
import { delay, silentLogger } from "./helpers.js";

interface FakeState {
  albums: AlbumDto[];
  created: string[];
  added: Array<{ albumId: string; assetIds: string[] }>;
  listCalls: number;
}

function fakeImmich(state: FakeState): Pick<ImmichClient, "listAlbums" | "createAlbum" | "addAssetsToAlbum"> {
  return {
    async listAlbums() {
      state.listCalls += 1;
      return [...state.albums];
    },
    async createAlbum(name: string) {
      state.created.push(name);
      const album = { id: `album-${name}`, albumName: name };
      state.albums.push(album);
      return album;
    },
    async addAssetsToAlbum(albumId: string, assetIds: string[]) {
      state.added.push({ albumId, assetIds });
    },
  };
}

function state(albums: AlbumDto[] = []): FakeState {
  return { albums, created: [], added: [], listCalls: 0 };
}

test("load maps albums case-insensitively and reports duplicates", async () => {
  const warnings: string[] = [];
  const current = state([
    { id: "1", albumName: "Art" },
    { id: "2", albumName: "art" },
  ]);
  const resolver = new AlbumResolver(fakeImmich(current), {
    ...silentLogger,
    warn: (message) => warnings.push(message),
  });
  await resolver.load();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /duplicate album/);
});

test("ensure reuses an existing album regardless of case", async () => {
  const current = state([{ id: "art-id", albumName: "Art" }]);
  const resolver = new AlbumResolver(fakeImmich(current), silentLogger);
  assert.equal(await resolver.ensure("art"), "art-id");
  assert.deepEqual(current.created, []);
});

test("ensure creates a missing album once and caches it", async () => {
  const current = state();
  const resolver = new AlbumResolver(fakeImmich(current), silentLogger);
  assert.equal(await resolver.ensure("art"), "album-art");
  assert.equal(await resolver.ensure("ART"), "album-art");
  assert.deepEqual(current.created, ["art"]);
  assert.equal(current.listCalls, 1);
});

test("add ensures the album and attaches the asset", async () => {
  const current = state();
  const resolver = new AlbumResolver(fakeImmich(current), silentLogger);
  assert.equal(await resolver.add("asset-1", "art"), "album-art");
  assert.deepEqual(current.added, [{ albumId: "album-art", assetIds: ["asset-1"] }]);
});

test("concurrent adds share one create and file every asset into that album", async () => {
  const current = state();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const immich: Pick<ImmichClient, "listAlbums" | "createAlbum" | "addAssetsToAlbum"> = {
    async listAlbums() {
      return [...current.albums];
    },
    async createAlbum(name: string) {
      current.created.push(name);
      await gate;
      const album = { id: `album-${current.created.length}`, albumName: name };
      current.albums.push(album);
      return album;
    },
    async addAssetsToAlbum(albumId: string, assetIds: string[]) {
      current.added.push({ albumId, assetIds });
    },
  };
  const resolver = new AlbumResolver(immich, silentLogger);
  // Three assets reach ensure() before the first create finishes, as with LLM_CONCURRENCY > 1.
  const running = Promise.all([resolver.add("a", "art"), resolver.add("b", "art"), resolver.add("c", "ART")]);
  await delay(5);
  release();
  assert.deepEqual(await running, ["album-1", "album-1", "album-1"]);
  assert.deepEqual(current.created, ["art"]);
  assert.deepEqual(
    current.added.map((entry) => entry.albumId),
    ["album-1", "album-1", "album-1"],
  );
});

test("ensure reloads and reuses the winner after a duplicate create", async () => {
  const albums: AlbumDto[] = [];
  const resolver = new AlbumResolver(
    {
      async listAlbums() {
        return [...albums];
      },
      async createAlbum(name: string) {
        // Another run created it between our list and our create.
        albums.push({ id: "winner", albumName: name });
        throw new HttpError("conflict", 409, "http://x/albums", "album exists");
      },
      async addAssetsToAlbum() {},
    },
    silentLogger,
  );
  assert.equal(await resolver.ensure("art"), "winner");
});

test("ensure recovers from a duplicate create reported as a 400 body", async () => {
  const albums: AlbumDto[] = [];
  const resolver = new AlbumResolver(
    {
      async listAlbums() {
        return [...albums];
      },
      async createAlbum(name: string) {
        albums.push({ id: "winner-400", albumName: name });
        throw new HttpError("bad request", 400, "http://x/albums", 'Album "art" already exists');
      },
      async addAssetsToAlbum() {},
    },
    silentLogger,
  );
  assert.equal(await resolver.ensure("art"), "winner-400");
});

test("ensure rethrows a duplicate error that names no existing album", async () => {
  const resolver = new AlbumResolver(
    {
      async listAlbums() {
        return [];
      },
      async createAlbum() {
        throw new HttpError("conflict", 409, "http://x/albums", "album exists");
      },
      async addAssetsToAlbum() {},
    },
    silentLogger,
  );
  await assert.rejects(() => resolver.ensure("art"), /conflict/);
});

test("ensure rethrows a non-duplicate creation error", async () => {
  const resolver = new AlbumResolver(
    {
      async listAlbums() {
        return [];
      },
      async createAlbum() {
        throw new HttpError("unauthorized", 401, "http://x/albums", "nope");
      },
      async addAssetsToAlbum() {},
    },
    silentLogger,
  );
  await assert.rejects(() => resolver.ensure("art"), /unauthorized/);
});
