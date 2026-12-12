import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  enqueue,
  ensureQueueDir,
  fileQueue,
  isSafeQueueId,
  memoryQueue,
  parseAttempts,
  readQueue,
  removeFromQueue,
  writeAttempts,
} from "../src/queue.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "immich-tagger-queue-"));
}

test("parseAttempts handles empty, valid and garbage content", () => {
  assert.equal(parseAttempts(""), 0);
  assert.equal(parseAttempts("attempts=2\n"), 2);
  assert.equal(parseAttempts("attempts=0"), 0);
  assert.equal(parseAttempts("something\nattempts=4\nmore"), 4);
  assert.equal(parseAttempts("attempts=abc"), 0);
  assert.equal(parseAttempts("garbage"), 0);
});

test("isSafeQueueId rejects path traversal and separators", () => {
  assert.equal(isSafeQueueId("123e4567-e89b-12d3-a456-426614174000"), true);
  assert.equal(isSafeQueueId("asset-1"), true);
  assert.equal(isSafeQueueId("../etc/passwd"), false);
  assert.equal(isSafeQueueId("a/b"), false);
  assert.equal(isSafeQueueId(".hidden"), false);
  assert.equal(isSafeQueueId(""), false);
});

test("readQueue returns [] for a missing directory", async () => {
  const dir = await tempDir();
  try {
    assert.deepEqual(await readQueue(join(dir, "missing")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("enqueue creates empty files and never resets attempts", async () => {
  const dir = await tempDir();
  try {
    await ensureQueueDir(dir);
    assert.equal(await enqueue(dir, "a"), true);
    assert.equal(await readFile(join(dir, "a"), "utf8"), "");
    await writeAttempts(dir, "a", 2);
    assert.equal(await enqueue(dir, "a"), false);
    assert.deepEqual(await readQueue(dir), [{ id: "a", attempts: 2 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("enqueue refuses unsafe ids", async () => {
  const dir = await tempDir();
  try {
    await ensureQueueDir(dir);
    await assert.rejects(() => enqueue(dir, "../escape"), /unsafe asset id/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readQueue sorts ids, reads attempts and ignores junk", async () => {
  const dir = await tempDir();
  try {
    await ensureQueueDir(dir);
    await enqueue(dir, "b");
    await enqueue(dir, "a");
    await writeAttempts(dir, "b", 1);
    await writeFile(join(dir, ".DS_Store"), "not an asset");
    await mkdir(join(dir, "subdir"));
    const entries = await readQueue(dir);
    assert.deepEqual(entries, [
      { id: "a", attempts: 0 },
      { id: "b", attempts: 1 },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("removeFromQueue is idempotent", async () => {
  const dir = await tempDir();
  try {
    await ensureQueueDir(dir);
    await enqueue(dir, "a");
    await removeFromQueue(dir, "a");
    await removeFromQueue(dir, "a");
    assert.deepEqual(await readQueue(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fileQueue is the .pending directory behind the same interface", async () => {
  const dir = await tempDir();
  try {
    const queue = fileQueue(dir);
    await queue.ensure();
    assert.equal(await queue.enqueue("a"), true);
    assert.equal(await queue.enqueue("a"), false);
    await queue.setAttempts("a", 1);
    assert.deepEqual(await queue.read(), [{ id: "a", attempts: 1 }]);
    await queue.remove("a");
    await queue.remove("a");
    assert.deepEqual(await queue.read(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("memoryQueue sorts and ages entries without touching disk", async () => {
  const dir = await tempDir();
  try {
    const queue = memoryQueue();
    await queue.ensure();
    assert.deepEqual(await queue.read(), []);
    assert.equal(await queue.enqueue("b"), true);
    assert.equal(await queue.enqueue("a"), true);
    assert.equal(await queue.enqueue("a"), false);
    await queue.setAttempts("b", 2);
    assert.deepEqual(await queue.read(), [
      { id: "a", attempts: 0 },
      { id: "b", attempts: 2 },
    ]);
    await queue.remove("a");
    await queue.remove("a");
    assert.deepEqual(await queue.read(), [{ id: "b", attempts: 2 }]);
    // Nothing was written anywhere, so the directory it could have used stays empty.
    assert.deepEqual(await readQueue(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
