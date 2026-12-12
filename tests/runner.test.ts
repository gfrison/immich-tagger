import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { Config } from "../src/config.js";
import type { Frame } from "../src/frames.js";
import { HttpError } from "../src/http.js";
import type { Asset, ImmichClient, TagDto, TimeBucketDto, TimelineQuery } from "../src/immich.js";
import type { LlmClient, LlmImageRequest } from "../src/llm.js";
import { collectingLogger } from "../src/logger.js";
import { LocationResolver } from "../src/location.js";
import { enqueue, ensureQueueDir, readQueue, writeAttempts } from "../src/queue.js";
import { run, type RunnerDeps } from "../src/runner.js";
import { TagResolver } from "../src/tags.js";
import { delay, testConfig } from "./helpers.js";

function makeAsset(id: string, overrides: Partial<Asset> = {}): Asset {
  return {
    id,
    type: "IMAGE",
    fileCreatedAt: "2026-01-01T00:00:00Z",
    originalFileName: `${id}.jpg`,
    ...overrides,
  };
}

interface Calls {
  buckets: TimelineQuery[];
  assets: Array<{ timeBucket: string; query: TimelineQuery }>;
  descriptions: Array<{ id: string; description: string }>;
  metadataWrites: Array<{ id: string; key: string; value: unknown }>;
  tagAttach: Array<{ assetId: string; tagIds: string[] }>;
  createdTags: string[];
  thumbnails: Array<{ id: string; size: string }>;
  albumsAdded: Array<{ assetId: string; albumId: string }>;
  createdAlbums: string[];
  archived: string[];
  trashed: string[];
}

interface FakeImmichOptions {
  buckets?: TimeBucketDto[];
  assetsByBucket?: Record<string, Asset[]>;
  /** Stored immich-tagger:version values, keyed by asset id. */
  versions?: Record<string, unknown>;
  tags?: TagDto[];
  metadataErrors?: string[];
  tagAttachError?: Error;
  thumbnailError?: Error;
  detailAssets?: Record<string, Asset>;
  geocode?: unknown;
  geocodeError?: Error;
}

function makeFakeImmich(options: FakeImmichOptions = {}): { client: ImmichClient; calls: Calls } {
  const calls: Calls = {
    buckets: [],
    assets: [],
    descriptions: [],
    metadataWrites: [],
    tagAttach: [],
    createdTags: [],
    thumbnails: [],
    albumsAdded: [],
    createdAlbums: [],
    archived: [],
    trashed: [],
  };
  const metadata = new Map<string, unknown>();
  for (const [id, value] of Object.entries(options.versions ?? {})) {
    metadata.set(id, value);
  }
  const tags: TagDto[] = [...(options.tags ?? [])];
  const albums = new Map<string, { id: string; albumName: string }>();
  const metadataErrors = new Set(options.metadataErrors ?? []);
  const knownAssets = new Map<string, Asset>();
  for (const list of Object.values(options.assetsByBucket ?? {})) {
    for (const asset of list) {
      knownAssets.set(asset.id, asset);
    }
  }
  for (const [id, asset] of Object.entries(options.detailAssets ?? {})) {
    knownAssets.set(id, asset);
  }

  const client: ImmichClient = {
    async getApiKeyInfo() {
      return { name: "test-key", permissions: ["all"] };
    },
    async listBuckets(query) {
      calls.buckets.push(query);
      return options.buckets ?? [];
    },
    async listAssets(timeBucket, query) {
      calls.assets.push({ timeBucket, query });
      return options.assetsByBucket?.[timeBucket] ?? [];
    },
    async getThumbnail(id, size) {
      calls.thumbnails.push({ id, size });
      if (options.thumbnailError) {
        throw options.thumbnailError;
      }
      return { data: Buffer.from(`image-${id}`), contentType: "image/jpeg" };
    },
    async getMetadata(id) {
      if (metadataErrors.has(id)) {
        throw new Error("metadata boom");
      }
      return metadata.get(id);
    },
    async setMetadata(id, key, value) {
      calls.metadataWrites.push({ id, key, value });
      metadata.set(id, value);
    },
    async updateDescription(id, description) {
      calls.descriptions.push({ id, description });
    },
    async getAsset(id) {
      const asset = knownAssets.get(id);
      if (!asset) {
        throw new HttpError("not found", 404, `http://immich/api/assets/${id}`, "{}");
      }
      return asset;
    },
    async listTags() {
      return [...tags];
    },
    async createTag(name) {
      calls.createdTags.push(name);
      const tag = { id: `tag-${name}`, name, value: name };
      tags.push(tag);
      return tag;
    },
    async tagAssets(assetId, tagIds) {
      if (options.tagAttachError) {
        throw options.tagAttachError;
      }
      calls.tagAttach.push({ assetId, tagIds });
    },
    async listAlbums() {
      return [...albums.values()];
    },
    async createAlbum(name) {
      calls.createdAlbums.push(name);
      const album = { id: `album-${name}`, albumName: name };
      albums.set(name.toLowerCase(), album);
      return album;
    },
    async addAssetsToAlbum(albumId, assetIds) {
      for (const assetId of assetIds) {
        calls.albumsAdded.push({ assetId, albumId });
      }
    },
    async archiveAsset(id) {
      calls.archived.push(id);
    },
    async trashAsset(id) {
      calls.trashed.push(id);
    },
    async reverseGeocode() {
      if (options.geocodeError) {
        throw options.geocodeError;
      }
      return Array.isArray(options.geocode) ? options.geocode : [];
    },
  };
  return { client, calls };
}

function makeFakeLlm(
  responses: string[] | ((request: LlmImageRequest, index: number) => string | Promise<string>),
): { client: LlmClient; calls: LlmImageRequest[] } {
  const calls: LlmImageRequest[] = [];
  const queue = Array.isArray(responses) ? [...responses] : undefined;
  return {
    calls,
    client: {
      async chatWithImage(request) {
        calls.push(request);
        if (typeof responses === "function") {
          return responses(request, calls.length - 1);
        }
        const next = queue?.shift();
        if (next === undefined) {
          throw new Error("no more fake LLM responses");
        }
        return next;
      },
    },
  };
}

const validResponse = '{"description":"A dog in a park.","tags":["dog","park"]}';

function makeFrame(overrides: Partial<Frame> & { name: string }): Frame {
  return {
    priority: 0,
    trigger: `trigger for ${overrides.name}`,
    tags: [],
    threshold: 0.7,
    ...overrides,
  };
}

function frameResponse(frames: Record<string, number>): string {
  return JSON.stringify({ description: "A thing.", tags: ["dog"], frames });
}

function makeDeps(
  immich: ImmichClient,
  llm: LlmClient,
  configOverrides: Partial<Config> = {},
): { deps: RunnerDeps; lines: string[] } {
  const { logger, lines } = collectingLogger();
  const config = testConfig(configOverrides);
  return {
    lines,
    deps: {
      config,
      immich,
      llm,
      tags: new TagResolver(immich, logger),
      locations: new LocationResolver(immich, logger),
      basePrompt: "Base prompt.",
      model: "test-model",
      logger,
    },
  };
}

test("stops at the first fully visited bucket", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "2026-02" }, { timeBucket: "2026-01" }],
    assetsByBucket: { "2026-02": [makeAsset("a"), makeAsset("b")], "2026-01": [makeAsset("c")] },
    versions: { a: 1, b: 1 },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  const summary = await run(deps);
  assert.equal(summary.stopReason, "fully-visited");
  assert.equal(summary.bucketsScanned, 1);
  assert.equal(summary.versionSkipped, 2);
  assert.equal(llm.calls.length, 0);
  assert.equal(summary.processed, 0);
});

test("processes an asset whose stored version is below the configured one", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
    versions: { a: 1 },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  deps.taggerVersion = 2;
  const summary = await run(deps);
  assert.equal(summary.processed, 1);
  assert.equal(summary.versionSkipped, 1);
  assert.deepEqual(calls.metadataWrites, [{ id: "a", key: "immich-tagger:version", value: { version: 2 } }]);
});

test("skips an asset already at the configured version", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
    versions: { a: 2 },
  });
  const llm = makeFakeLlm([]);
  const { deps } = makeDeps(client, llm.client);
  deps.taggerVersion = 2;
  const summary = await run(deps);
  assert.equal(summary.stopReason, "fully-visited");
  assert.equal(summary.versionSkipped, 1);
  assert.equal(summary.processed, 0);
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(calls.metadataWrites, []);
});

test("skips an asset whose stored version is newer than the configured one", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
    versions: { a: 5 },
  });
  const llm = makeFakeLlm([]);
  const { deps } = makeDeps(client, llm.client);
  deps.taggerVersion = 2;
  const summary = await run(deps);
  assert.equal(summary.versionSkipped, 1);
  assert.equal(llm.calls.length, 0);
});

test("accepts a numeric string version and processes an unreadable one", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("current"), makeAsset("garbage")] },
    versions: { current: "2", garbage: "not-a-number" },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  deps.taggerVersion = 2;
  const summary = await run(deps);
  // "current" is skipped on the fetch pass and "garbage" on the pass after it is marked.
  assert.equal(summary.versionSkipped, 2);
  assert.equal(summary.processed, 1);
  assert.deepEqual(calls.thumbnails.map((call) => call.id), ["garbage"]);
  assert.deepEqual(calls.metadataWrites, [
    { id: "garbage", key: "immich-tagger:version", value: { version: 2 } },
  ]);
});

test("reprocesses a queued entry from an older version", async () => {
  const { client, calls } = makeFakeImmich({ buckets: [], versions: { a: 1 }, detailAssets: { a: makeAsset("a") } });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  deps.taggerVersion = 2;
  await ensureQueueDir(deps.config.pendingDir);
  await enqueue(deps.config.pendingDir, "a");

  const summary = await run(deps);
  assert.equal(summary.processed, 1);
  assert.deepEqual(calls.metadataWrites, [{ id: "a", key: "immich-tagger:version", value: { version: 2 } }]);
  assert.deepEqual(await readQueue(deps.config.pendingDir), []);
});

test("uses a custom version metadata key", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client, { versionKey: "custom:version" });
  await run(deps);
  assert.equal(calls.metadataWrites[0]?.key, "custom:version");
});

test("falls back to the configured version when the frames file sets none", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
    versions: { a: 2 },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client, { taggerVersion: 3 });
  const summary = await run(deps);
  assert.equal(summary.processed, 1);
  assert.deepEqual(calls.metadataWrites, [{ id: "a", key: "immich-tagger:version", value: { version: 3 } }]);
});

test("merges new tags with the existing vocabulary", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "2026-02" }],
    assetsByBucket: { "2026-02": [makeAsset("a")] },
    tags: [{ id: "dog-id", name: "dog", value: "dog", updatedAt: "2026-01-01T00:00:00Z" }],
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  await run(deps);
  assert.match(llm.calls[0]?.prompt ?? "", /Existing tags/);
  assert.match(llm.calls[0]?.prompt ?? "", /dog/);
});

test("processes queued assets, skips current ones and marks them", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "2026-02" }],
    assetsByBucket: { "2026-02": [makeAsset("visited"), makeAsset("fresh")] },
    versions: { visited: 1 },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  const summary = await run(deps);
  assert.equal(summary.stopReason, "fully-visited");
  assert.equal(summary.processed, 1);
  assert.equal(summary.llmCalls, 1);
  assert.equal(llm.calls.length, 1);
  assert.deepEqual(calls.metadataWrites.map((write) => write.id), ["fresh"]);
  assert.deepEqual(calls.metadataWrites[0], {
    id: "fresh",
    key: "immich-tagger:version",
    value: { version: 1 },
  });
  assert.deepEqual(await readQueue(deps.config.pendingDir), []);
});

test("empty buckets are skipped and do not stop the scan", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "2026-02" }, { timeBucket: "2026-01" }],
    assetsByBucket: { "2026-02": [], "2026-01": [makeAsset("a")] },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  const summary = await run(deps);
  assert.equal(summary.stopReason, "fully-visited");
  assert.equal(summary.bucketsScanned, 2);
  assert.equal(summary.processed, 1);
});

test("filters out non-image assets", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "2026-02" }],
    assetsByBucket: {
      "2026-02": [makeAsset("video", { type: "VIDEO" }), makeAsset("image", { type: "IMAGE" })],
    },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  const summary = await run(deps);
  assert.equal(summary.processed, 1);
  assert.equal(summary.queued, 1);
});

test("respects MAX_BUCKETS", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }, { timeBucket: "2" }, { timeBucket: "3" }],
    assetsByBucket: { "1": [makeAsset("a")], "2": [makeAsset("b")], "3": [makeAsset("c")] },
  });
  const llm = makeFakeLlm([validResponse, validResponse, validResponse]);
  const { deps } = makeDeps(client, llm.client, { maxBuckets: 2 });
  const summary = await run(deps);
  assert.equal(summary.stopReason, "max-buckets");
  assert.equal(summary.bucketsScanned, 2);
  assert.equal(summary.processed, 2);
});

test("passes scan order and visibility to Immich", async () => {
  const { client, calls } = makeFakeImmich({ buckets: [{ timeBucket: "1" }] });
  const llm = makeFakeLlm([]);
  const { deps } = makeDeps(client, llm.client, { scanOrder: "asc", visibility: "archive" });
  await run(deps);
  assert.deepEqual(calls.buckets[0], { order: "asc", visibility: "archive" });
  assert.deepEqual(calls.assets[0]?.query, { order: "asc", visibility: "archive" });
});

test("continues past fully visited buckets when the stop is disabled", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "2026-02" }, { timeBucket: "2026-01" }],
    assetsByBucket: { "2026-02": [makeAsset("a")], "2026-01": [makeAsset("b")] },
    versions: { a: 1 },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client, { stopOnVisitedBucket: false });
  const summary = await run(deps);
  assert.equal(summary.stopReason, "exhausted");
  assert.equal(summary.bucketsScanned, 2);
  assert.equal(summary.processed, 1);
});

test("keeps an existing description", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a", { description: "User wrote this" })] },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  await run(deps);
  assert.equal(calls.descriptions.length, 0);
  assert.equal(calls.metadataWrites.length, 1);
});

test("writes an empty description and honors the overwrite flag", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a", { description: "" }), makeAsset("b", { description: "old" })] },
  });
  const llm = makeFakeLlm([validResponse, validResponse]);
  const { deps } = makeDeps(client, llm.client, { overwriteDescription: true });
  await run(deps);
  assert.deepEqual(calls.descriptions.map((entry) => entry.id), ["a", "b"]);
});

test("skips description writes when it is unknown, unless overwrite is set", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  await run(deps);
  assert.equal(calls.descriptions.length, 0);

  const second = makeFakeImmich({ buckets: [{ timeBucket: "1" }], assetsByBucket: { "1": [makeAsset("a")] } });
  const deps2 = makeDeps(second.client, makeFakeLlm([validResponse]).client, { overwriteDescription: true });
  await run(deps2.deps);
  assert.equal(second.calls.descriptions.length, 1);
});

test("creates and attaches tags, skipping the call for an empty list", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a"), makeAsset("b")] },
  });
  const llm = makeFakeLlm([validResponse, '{"description":"Nothing here.","tags":[]}']);
  const { deps } = makeDeps(client, llm.client);
  await run(deps);
  assert.deepEqual(calls.createdTags, ["dog", "park"]);
  assert.deepEqual(calls.tagAttach, [{ assetId: "a", tagIds: ["tag-dog", "tag-park"] }]);
});

test("keeps a failed asset in the queue with attempts incremented", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
    tagAttachError: new Error("tag failed"),
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps, lines } = makeDeps(client, llm.client);
  const summary = await run(deps);
  assert.equal(summary.errors, 1);
  assert.equal(summary.stopReason, "retry-later");
  assert.equal(calls.metadataWrites.length, 0);
  assert.deepEqual(await readQueue(deps.config.pendingDir), [{ id: "a", attempts: 1 }]);
  assert.ok(lines.some((line) => line.includes("processing failed for a")));
});

test("skips exhausted assets and fetches again for new ones", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("old"), makeAsset("new")] },
  });
  const { deps } = makeDeps(client, makeFakeLlm([validResponse]).client, { maxAttempts: 1 });
  await ensureQueueDir(deps.config.pendingDir);
  await enqueue(deps.config.pendingDir, "old");
  await writeAttempts(deps.config.pendingDir, "old", 1);

  const summary = await run(deps);
  assert.equal(summary.processed, 1);
  assert.equal(summary.queued, 1);
  assert.deepEqual(calls.thumbnails.map((call) => call.id), ["new"]);
  assert.deepEqual(await readQueue(deps.config.pendingDir), [{ id: "old", attempts: 1 }]);
});

test("quits when every remaining file is exhausted and nothing new needs processing", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("old")] },
  });
  const llm = makeFakeLlm([]);
  const { deps } = makeDeps(client, llm.client, { maxAttempts: 1 });
  await ensureQueueDir(deps.config.pendingDir);
  await enqueue(deps.config.pendingDir, "old");
  await writeAttempts(deps.config.pendingDir, "old", 1);

  const summary = await run(deps);
  assert.equal(summary.stopReason, "exhausted");
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(await readQueue(deps.config.pendingDir), [{ id: "old", attempts: 1 }]);
});

test("removes a queued entry whose marker was already written", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
    versions: { a: 1 },
  });
  const llm = makeFakeLlm([]);
  const { deps } = makeDeps(client, llm.client);
  await ensureQueueDir(deps.config.pendingDir);
  await enqueue(deps.config.pendingDir, "a");

  const summary = await run(deps);
  assert.equal(llm.calls.length, 0);
  // The drain and the fetch pass that follows both look at it, but it is counted once.
  assert.equal(summary.versionSkipped, 1);
  assert.equal(summary.stopReason, "fully-visited");
  assert.deepEqual(await readQueue(deps.config.pendingDir), []);
});

test("drops queued assets that no longer exist", async () => {
  const { client } = makeFakeImmich({ buckets: [] });
  const llm = makeFakeLlm([]);
  const { deps } = makeDeps(client, llm.client);
  await ensureQueueDir(deps.config.pendingDir);
  await enqueue(deps.config.pendingDir, "ghost");

  const summary = await run(deps);
  assert.equal(summary.errors, 0);
  assert.equal(llm.calls.length, 0);
  assert.deepEqual(await readQueue(deps.config.pendingDir), []);
});

test("does not write the version marker when the LLM output is invalid", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm(["not json"]);
  const { deps } = makeDeps(client, llm.client);
  const summary = await run(deps);
  assert.equal(summary.errors, 1);
  assert.equal(calls.metadataWrites.length, 0);
  assert.equal(calls.descriptions.length, 0);
  assert.deepEqual(await readQueue(deps.config.pendingDir), [{ id: "a", attempts: 1 }]);
});

test("dry run calls the LLM but writes nothing and leaves the queue untouched", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client, { dryRun: true });
  const summary = await run(deps);
  assert.equal(summary.stopReason, "dry-run");
  assert.equal(llm.calls.length, 1);
  assert.equal(summary.processed, 1);
  assert.equal(calls.descriptions.length, 0);
  assert.equal(calls.tagAttach.length, 0);
  assert.equal(calls.metadataWrites.length, 0);
  // A dry run works from an in-memory queue, so not one file lands in .pending.
  assert.deepEqual(await readQueue(deps.config.pendingDir), []);
  assert.equal(existsSync(deps.config.pendingDir), false, "a dry run must not even create .pending");
});

test("dry run does not inflate attempts when the LLM fails", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm(["not json"]);
  const { deps } = makeDeps(client, llm.client, { dryRun: true });
  const summary = await run(deps);
  assert.equal(summary.errors, 1);
  // A dry run must leave no lasting side effects: the real queue is never
  // written at all, so a later real run still processes the asset from zero.
  assert.deepEqual(await readQueue(deps.config.pendingDir), []);
});

test("aborts the whole run when the API key lacks a permission", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a"), makeAsset("b")] },
    thumbnailError: new HttpError(
      "forbidden",
      403,
      "http://immich/api/assets/a/thumbnail",
      '{"message":"Missing required permission: asset.view"}',
    ),
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps, lines } = makeDeps(client, llm.client);
  await assert.rejects(() => run(deps), /asset\.view/);
  // One message instead of one error per asset.
  assert.equal(lines.filter((line) => line.includes("aborted:")).length, 1);
});

test("processes several assets in parallel when LLM_CONCURRENCY allows", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a"), makeAsset("b"), makeAsset("c")] },
  });
  const llm = makeFakeLlm([validResponse, validResponse, validResponse]);
  const { deps } = makeDeps(client, llm.client, { llmConcurrency: 3 });
  const summary = await run(deps);
  assert.equal(summary.processed, 3);
  assert.equal(summary.errors, 0);
  assert.equal(llm.calls.length, 3);
});

test("logs progress with the processed and remaining counts", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a"), makeAsset("b")] },
  });
  const llm = makeFakeLlm([validResponse, validResponse]);
  const { deps, lines } = makeDeps(client, llm.client);
  await run(deps);
  assert.deepEqual(
    lines.filter((line) => line.includes("PROGRESS")),
    [
      "INFO PROGRESS done=1/2 processed=1 errors=0 remaining=1",
      "INFO PROGRESS done=2/2 processed=2 errors=0 remaining=0",
    ],
  );
  assert.ok(lines.includes("INFO fetch: 2 new asset(s) to process; queue: 2 asset(s) pending"));
});

test("progress lines stay distinct when assets are processed in parallel", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a"), makeAsset("b"), makeAsset("c")] },
  });
  const llm = makeFakeLlm([validResponse, validResponse, validResponse]);
  const { deps, lines } = makeDeps(client, llm.client, { llmConcurrency: 3 });
  const summary = await run(deps);
  assert.equal(summary.processed, 3);
  const progress = lines.filter((line) => line.includes("PROGRESS"));
  assert.equal(progress.length, 3);
  // Each line must be a snapshot at its own completion, not the final counters.
  assert.equal(new Set(progress).size, 3, progress.join(" | "));
  assert.deepEqual(
    progress.map((line) => line.match(/done=(\d)/)?.[1]).sort(),
    ["1", "2", "3"],
  );
});

test("drops a queued asset whose thumbnail no longer exists", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
    thumbnailError: new HttpError("gone", 404, "http://immich/api/assets/a/thumbnail", "{}"),
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  const summary = await run(deps);
  assert.equal(summary.errors, 0);
  assert.equal(llm.calls.length, 0);
  assert.equal(calls.metadataWrites.length, 0);
  assert.deepEqual(await readQueue(deps.config.pendingDir), []);
});

test("includes location context in the prompt when EXIF has coordinates", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: {
      "1": [makeAsset("a", { exifInfo: { latitude: 45.46, longitude: 9.19, city: "Milan", country: "Italy" } })],
    },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  await run(deps);
  assert.match(llm.calls[0]?.prompt ?? "", /Location context \(from photo GPS metadata\): Milan, Italy\./);
});

test("counts metadata check errors and keeps scanning", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("bad"), makeAsset("good")] },
    metadataErrors: ["bad"],
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  const summary = await run(deps);
  assert.equal(summary.errors, 2);
  assert.equal(summary.processed, 1);
});

test("reads a garbage attempts file as zero", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  await ensureQueueDir(deps.config.pendingDir);
  await enqueue(deps.config.pendingDir, "a");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(`${deps.config.pendingDir}/a`, "garbage");
  assert.match(await readFile(`${deps.config.pendingDir}/a`, "utf8"), /garbage/);
  const summary = await run(deps);
  assert.equal(summary.processed, 1);
  assert.equal(summary.errors, 0);
});

test("applies the album, archive and tags of a matching frame", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a", { description: "" })] },
  });
  const frame = makeFrame({
    name: "art",
    priority: 10,
    album: "art",
    archive: true,
    tags: ["art", "dog"],
  });
  const llm = makeFakeLlm([frameResponse({ art: 0.9 })]);
  const { deps } = makeDeps(client, llm.client);
  deps.frames = [frame];
  const summary = await run(deps);
  assert.equal(summary.processed, 1);
  assert.deepEqual(calls.createdTags, ["dog", "art"]);
  assert.deepEqual(calls.albumsAdded, [{ assetId: "a", albumId: "album-art" }]);
  assert.deepEqual(calls.archived, ["a"]);
  assert.equal(calls.metadataWrites.length, 1);
});

test("logs the frame confidence scores on the LLM line", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm([frameResponse({ art: 0.9, screenshot: 0.125 })]);
  const { deps, lines } = makeDeps(client, llm.client);
  deps.frames = [
    makeFrame({ name: "art", album: "art" }),
    makeFrame({ name: "screenshot", archive: true }),
    makeFrame({ name: "document" }),
  ];
  await run(deps);

  const llmLine = lines.find((line) => line.includes(" LLM a "))!;
  // The scores ride on the LLM line, and "document" is absent from the response
  // so it reads as "-" rather than a fake 0.00.
  assert.match(llmLine, /frames=\[art=0\.90 screenshot=0\.13 document=-\]/);
  const framesLine = lines.find((line) => line.includes("FRAMES a "))!;
  assert.equal(framesLine, "INFO FRAMES a matched=[art]");
});

test("omits the scores from the LLM line when no frames are configured", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps, lines } = makeDeps(client, llm.client);
  await run(deps);

  const llmLine = lines.find((line) => line.includes(" LLM a "))!;
  assert.ok(!llmLine.includes("frames="), llmLine);
  assert.ok(!lines.some((line) => line.includes("FRAMES")), lines.join("\n"));
});

test("ignores a frame below its threshold", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const frame = makeFrame({ name: "art", album: "art", archive: true, threshold: 0.8 });
  const llm = makeFakeLlm([frameResponse({ art: 0.79 })]);
  const { deps } = makeDeps(client, llm.client);
  deps.frames = [frame];
  await run(deps);
  assert.deepEqual(calls.albumsAdded, []);
  assert.deepEqual(calls.archived, []);
});

test("higher priority wins when matching frames disagree", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const low = makeFrame({ name: "low", priority: 1, album: "low", archive: false });
  const high = makeFrame({ name: "high", priority: 10, album: "high", archive: true });
  const llm = makeFakeLlm([frameResponse({ low: 0.9, high: 0.9 })]);
  const { deps } = makeDeps(client, llm.client);
  deps.frames = [low, high];
  await run(deps);
  assert.deepEqual(calls.albumsAdded, [{ assetId: "a", albumId: "album-high" }]);
  assert.deepEqual(calls.archived, ["a"]);
});

test("a frame that omits a property does not suppress another frame's explicit value", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const high = makeFrame({ name: "high", priority: 10 });
  const low = makeFrame({ name: "low", priority: 1, archive: true });
  const llm = makeFakeLlm([frameResponse({ high: 0.9, low: 0.9 })]);
  const { deps } = makeDeps(client, llm.client);
  deps.frames = [high, low];
  await run(deps);
  assert.deepEqual(calls.archived, ["a"]);
});

test("delete short-circuits tags, album, archive and the version marker", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const trash = makeFrame({ name: "junk", priority: 20, delete: true });
  const art = makeFrame({ name: "art", priority: 10, album: "art", archive: true, tags: ["art"] });
  const llm = makeFakeLlm([frameResponse({ junk: 0.95, art: 0.95 })]);
  const { deps } = makeDeps(client, llm.client);
  deps.frames = [art, trash];
  const summary = await run(deps);
  assert.equal(summary.processed, 1);
  assert.deepEqual(calls.trashed, ["a"]);
  assert.deepEqual(calls.albumsAdded, []);
  assert.deepEqual(calls.archived, []);
  assert.deepEqual(calls.createdTags, []);
  assert.equal(calls.descriptions.length, 0);
  assert.equal(calls.metadataWrites.length, 0);
});

test("a delete frame below its threshold leaves the asset alone", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const frame = makeFrame({ name: "junk", delete: true });
  const llm = makeFakeLlm([frameResponse({ junk: 0.2 })]);
  const { deps } = makeDeps(client, llm.client);
  deps.frames = [frame];
  await run(deps);
  assert.deepEqual(calls.trashed, []);
  assert.equal(calls.metadataWrites.length, 1);
});

test("dry run reports frame actions without writing them", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const frame = makeFrame({ name: "art", album: "art", archive: true, tags: ["art"] });
  const llm = makeFakeLlm([frameResponse({ art: 0.9 })]);
  const { deps, lines } = makeDeps(client, llm.client, { dryRun: true });
  deps.frames = [frame];
  await run(deps);
  assert.deepEqual(calls.albumsAdded, []);
  assert.deepEqual(calls.archived, []);
  assert.ok(lines.some((line) => line.includes('DRY-RUN would add a to album "art"')));
  assert.ok(lines.some((line) => line.includes("DRY-RUN would archive a")));
});

test("dry run does not drop a queued asset that no longer exists", async () => {
  const { client } = makeFakeImmich({ buckets: [] });
  const llm = makeFakeLlm([]);
  const { deps } = makeDeps(client, llm.client, { dryRun: true });
  await ensureQueueDir(deps.config.pendingDir);
  await enqueue(deps.config.pendingDir, "ghost");

  const summary = await run(deps);
  assert.equal(summary.errors, 0);
  // A dry run must not consume pending work a later real run still has to do.
  assert.deepEqual(await readQueue(deps.config.pendingDir), [{ id: "ghost", attempts: 0 }]);
});

test("dry run does not remove a queued entry whose marker is already current", async () => {
  const { client } = makeFakeImmich({
    buckets: [],
    versions: { a: 1 },
    detailAssets: { a: makeAsset("a") },
  });
  const llm = makeFakeLlm([]);
  const { deps } = makeDeps(client, llm.client, { dryRun: true });
  await ensureQueueDir(deps.config.pendingDir);
  await enqueue(deps.config.pendingDir, "a");

  await run(deps);
  assert.deepEqual(await readQueue(deps.config.pendingDir), [{ id: "a", attempts: 0 }]);
});

test("counts each bucket and asset once even when the queue triggers another pass", async () => {
  const { client } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a")] },
  });
  const llm = makeFakeLlm([validResponse]);
  const { deps } = makeDeps(client, llm.client);
  const summary = await run(deps);
  // The second fetch pass looks at the same bucket and asset again.
  assert.equal(summary.bucketsScanned, 1);
  assert.equal(summary.assetsScanned, 1);
  assert.equal(summary.versionSkipped, 1);
  assert.equal(summary.processed, 1);
});

test("concurrent assets file into a single album", async () => {
  const { client, calls } = makeFakeImmich({
    buckets: [{ timeBucket: "1" }],
    assetsByBucket: { "1": [makeAsset("a"), makeAsset("b"), makeAsset("c")] },
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  client.createAlbum = async (name: string) => {
    calls.createdAlbums.push(name);
    await gate;
    return { id: `album-${name}`, albumName: name };
  };
  const llm = makeFakeLlm([
    frameResponse({ art: 0.9 }),
    frameResponse({ art: 0.9 }),
    frameResponse({ art: 0.9 }),
  ]);
  const { deps } = makeDeps(client, llm.client, { llmConcurrency: 3 });
  deps.frames = [makeFrame({ name: "art", album: "art" })];

  const running = run(deps);
  await delay(20);
  release();
  const summary = await running;
  assert.equal(summary.processed, 3);
  assert.deepEqual(calls.createdAlbums, ["art"]);
  assert.deepEqual(
    calls.albumsAdded.map((entry) => entry.albumId).sort(),
    ["album-art", "album-art", "album-art"],
  );
  assert.deepEqual(
    calls.albumsAdded.map((entry) => entry.assetId).sort(),
    ["a", "b", "c"],
  );
});

