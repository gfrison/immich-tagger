import assert from "node:assert/strict";
import { test } from "node:test";
import { isCurrentVersion, storedVersion } from "../src/version.js";

test("storedVersion reads numbers, numeric strings and version objects", () => {
  assert.equal(storedVersion(2), 2);
  assert.equal(storedVersion(0), 0);
  assert.equal(storedVersion("2"), 2);
  assert.equal(storedVersion(" 2.5 "), 2.5);
  assert.equal(storedVersion({ version: 3 }), 3);
  assert.equal(storedVersion({ version: "3" }), 3);
});

test("storedVersion rejects anything that is not a finite number", () => {
  for (const value of [undefined, null, "", "  ", "two", true, false, {}, [], NaN, Infinity]) {
    assert.equal(storedVersion(value), undefined);
  }
});

test("isCurrentVersion skips only at or above the configured version", () => {
  assert.equal(isCurrentVersion(2, 2), true);
  assert.equal(isCurrentVersion(3, 2), true);
  assert.equal(isCurrentVersion("2", 2), true);
  assert.equal(isCurrentVersion(1, 2), false);
  assert.equal(isCurrentVersion("1", 2), false);
});

test("isCurrentVersion treats missing or unreadable metadata as not processed", () => {
  for (const value of [undefined, null, "", "garbage", {}, NaN]) {
    assert.equal(isCurrentVersion(value, 1), false);
  }
});

test("a stored version of zero is below any valid configured version", () => {
  assert.equal(isCurrentVersion(0, 1), false);
  assert.equal(isCurrentVersion("0", 1), false);
});
