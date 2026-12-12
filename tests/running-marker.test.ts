import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquireRunningMarker } from "../src/running-marker.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "immich-tagger-"));
}

test("acquire creates the marker with pid and timestamp", async () => {
  const dir = await tempDir();
  const path = join(dir, ".running");
  try {
    const marker = acquireRunningMarker(path, { pid: 1234, now: () => new Date("2026-01-02T03:04:05Z") });
    assert.ok(marker);
    assert.equal(readFileSync(path, "utf8"), "1234\n2026-01-02T03:04:05.000Z\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("acquire returns null when the marker already exists", async () => {
  const dir = await tempDir();
  const path = join(dir, ".running");
  try {
    const first = acquireRunningMarker(path);
    assert.ok(first);
    assert.equal(acquireRunningMarker(path), null);
    first.remove();
    assert.equal(existsSync(path), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("acquire takes over a marker left by a dead process", async () => {
  const dir = await tempDir();
  const path = join(dir, ".running");
  try {
    writeFileSync(path, "999999999\n2026-01-01T00:00:00.000Z\n");
    const warnings: string[] = [];
    const marker = acquireRunningMarker(path, { warn: (message) => warnings.push(message) });
    assert.ok(marker);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /stale running marker .*pid 999999999/);
    assert.equal(readFileSync(path, "utf8").split("\n")[0], String(process.pid));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("acquire takes over an unreadable marker", async () => {
  const dir = await tempDir();
  const path = join(dir, ".running");
  try {
    writeFileSync(path, "not a pid");
    const warnings: string[] = [];
    const marker = acquireRunningMarker(path, { warn: (message) => warnings.push(message) });
    assert.ok(marker);
    assert.match(warnings[0] ?? "", /unreadable running marker/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remove is idempotent", async () => {
  const dir = await tempDir();
  const path = join(dir, ".running");
  try {
    const marker = acquireRunningMarker(path);
    assert.ok(marker);
    marker.remove();
    marker.remove();
    assert.equal(existsSync(path), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("acquire creates parent directories", async () => {
  const dir = await tempDir();
  const path = join(dir, "nested", "state", ".running");
  try {
    const marker = acquireRunningMarker(path);
    assert.ok(marker);
    assert.equal(existsSync(path), true);
    marker.remove();
    assert.equal(existsSync(path), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
