import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../src/http.js";
import type { ImmichClient, TagDto } from "../src/immich.js";
import { TagResolver } from "../src/tags.js";
import { delay, silentLogger } from "./helpers.js";

interface FakeState {
  tags: TagDto[];
  created: string[];
  attached: Array<{ assetId: string; tagIds: string[] }>;
}

function fakeImmich(state: FakeState, onCreate?: (name: string, state: FakeState) => TagDto): Pick<ImmichClient, "listTags" | "createTag" | "tagAssets"> {
  return {
    async listTags() {
      return [...state.tags];
    },
    async createTag(name: string) {
      state.created.push(name);
      if (onCreate) {
        const tag = onCreate(name, state);
        state.tags.push(tag);
        return tag;
      }
      const tag = { id: `id-${name}`, name, value: name, updatedAt: "2026-01-01T00:00:00Z" };
      state.tags.push(tag);
      return tag;
    },
    async tagAssets(assetId: string, tagIds: string[]) {
      state.attached.push({ assetId, tagIds });
    },
  };
}

test("load maps tags case-insensitively and reports duplicates", async () => {
  const warnings: string[] = [];
  const state: FakeState = {
    tags: [
      { id: "1", name: "Dog", value: "Dog" },
      { id: "2", name: "dog", value: "dog" },
    ],
    created: [],
    attached: [],
  };
  const resolver = new TagResolver(fakeImmich(state), { ...silentLogger, warn: (message) => warnings.push(message) });
  await resolver.load();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /duplicate tag/);
});

test("vocabulary is ordered by updatedAt and capped", async () => {
  const state: FakeState = {
    tags: [
      { id: "1", name: "old", updatedAt: "2024-01-01T00:00:00Z" },
      { id: "2", name: "new", updatedAt: "2026-01-01T00:00:00Z" },
      { id: "3", name: "middle", updatedAt: "2025-01-01T00:00:00Z" },
    ],
    created: [],
    attached: [],
  };
  const resolver = new TagResolver(fakeImmich(state), silentLogger);
  await resolver.load();
  assert.deepEqual(resolver.vocabulary(2), ["new", "middle"]);
});

test("ensure reuses existing tags regardless of case", async () => {
  const state: FakeState = { tags: [{ id: "dog-id", name: "Dog", value: "Dog" }], created: [], attached: [] };
  const resolver = new TagResolver(fakeImmich(state), silentLogger);
  const ids = await resolver.ensure(["dog", "DOG"]);
  assert.deepEqual(ids, ["dog-id", "dog-id"]);
  assert.equal(state.created.length, 0);
});

test("ensure creates missing tags once and caches them", async () => {
  const state: FakeState = { tags: [], created: [], attached: [] };
  const resolver = new TagResolver(fakeImmich(state), silentLogger);
  const ids = await resolver.ensure(["cat", "cat"]);
  assert.deepEqual(ids, ["id-cat", "id-cat"]);
  assert.deepEqual(state.created, ["cat"]);
});

test("ensure reloads and retries after a duplicate tag race", async () => {
  const state: FakeState = { tags: [], created: [], attached: [] };
  const resolver = new TagResolver(
    fakeImmich(state, (name, current) => {
      current.tags.push({ id: "raced-id", name, value: name });
      throw new HttpError("conflict", 409, "http://x/tags", "already exists");
    }),
    silentLogger,
  );
  const ids = await resolver.ensure(["bird"]);
  assert.deepEqual(ids, ["raced-id"]);
  assert.equal(state.created.length, 1);
});

test("ensure reloads and retries after a duplicate create reported as a 400 body", async () => {
  const state: FakeState = { tags: [], created: [], attached: [] };
  const resolver = new TagResolver(
    fakeImmich(state, (name, current) => {
      current.tags.push({ id: "raced-400", name, value: name });
      throw new HttpError("bad request", 400, "http://x/tags", "Tag \"bird\" already exists");
    }),
    silentLogger,
  );
  const ids = await resolver.ensure(["bird"]);
  assert.deepEqual(ids, ["raced-400"]);
  assert.equal(state.created.length, 1);
});

test("ensure rethrows non-duplicate creation errors", async () => {
  const state: FakeState = { tags: [], created: [], attached: [] };
  const immich = fakeImmich(state);
  immich.createTag = async () => {
    throw new HttpError("unauthorized", 401, "http://x/tags", "nope");
  };
  const resolver = new TagResolver(immich, silentLogger);
  await assert.rejects(() => resolver.ensure(["x"]), HttpError);
});

test("attach skips empty lists and forwards tag ids", async () => {
  const state: FakeState = { tags: [], created: [], attached: [] };
  const resolver = new TagResolver(fakeImmich(state), silentLogger);
  await resolver.attach("asset-1", []);
  assert.equal(state.attached.length, 0);
  await resolver.attach("asset-1", ["a", "b"]);
  assert.deepEqual(state.attached, [{ assetId: "asset-1", tagIds: ["a", "b"] }]);
});

test("concurrent ensures share one create instead of creating one tag each", async () => {
  const state: FakeState = { tags: [], created: [], attached: [] };
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const immich = fakeImmich(state);
  immich.createTag = async (name: string) => {
    state.created.push(name);
    await gate;
    const tag = { id: `id-${name}`, name, value: name };
    state.tags.push(tag);
    return tag;
  };
  const resolver = new TagResolver(immich, silentLogger);
  // Three assets ask for the same new tag before the first create finishes.
  const pending = Promise.all([resolver.ensure(["dog"]), resolver.ensure(["Dog"]), resolver.ensure(["dog"])]);
  await delay(5);
  release();
  assert.deepEqual(await pending, [["id-dog"], ["id-dog"], ["id-dog"]]);
  assert.deepEqual(state.created, ["dog"]);
});
