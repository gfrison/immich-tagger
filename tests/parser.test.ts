import assert from "node:assert/strict";
import { test } from "node:test";
import type { Frame } from "../src/frames.js";
import { LlmParseError, normalizeDescription, normalizeFrameScores, normalizeTag, parseLlmResponse } from "../src/parser.js";

const options = { maxTags: 10, maxDescriptionWords: 20, maxTagLength: 64 };

test("parses plain JSON", () => {
  const result = parseLlmResponse('{"description":"A dog in a park.","tags":["dog","park"]}', options);
  assert.deepEqual(result, { description: "A dog in a park.", tags: ["dog", "park"], frames: {} });
});

test("parses fenced JSON", () => {
  const result = parseLlmResponse('```json\n{"description":"A cat.","tags":["cat"]}\n```', options);
  assert.deepEqual(result, { description: "A cat.", tags: ["cat"], frames: {} });
});

test("extracts JSON surrounded by prose", () => {
  const result = parseLlmResponse('Sure! Here it is: {"description":"A tree.","tags":["tree"]} Hope that helps.', options);
  assert.deepEqual(result, { description: "A tree.", tags: ["tree"], frames: {} });
});

test("accepts an empty tag list", () => {
  const result = parseLlmResponse('{"description":"A blank wall.","tags":[]}', options);
  assert.deepEqual(result, { description: "A blank wall.", tags: [], frames: {} });
});

test("normalizes, dedupes and caps tags", () => {
  const result = parseLlmResponse(
    JSON.stringify({
      description: "Stuff.",
      tags: ["#Dog", " dog ", "DOG", "city/milan", "a  b", "one", "two", "three", "four", "five", "six"],
    }),
    { ...options, maxTags: 5 },
  );
  assert.deepEqual(result.tags, ["dog", "city-milan", "a b", "one", "two"]);
});

test("truncates a long description at a word boundary", () => {
  const words = Array.from({ length: 25 }, (_, index) => `w${index + 1}`).join(" ");
  const result = parseLlmResponse(JSON.stringify({ description: words, tags: [] }), options);
  assert.equal(result.description.split(" ").length, 20);
  assert.ok(result.description.endsWith("w20."));
});

test("keeps punctuation when truncating", () => {
  const raw = `${Array.from({ length: 21 }, (_, index) => `w${index + 1}`).join(" ")}.`;
  const result = parseLlmResponse(JSON.stringify({ description: raw, tags: [] }), options);
  assert.equal(result.description.split(" ").length, 20);
  assert.ok(result.description.endsWith("w20."));
});

test("rejects invalid JSON", () => {
  assert.throws(() => parseLlmResponse("not json", options), LlmParseError);
});

test("rejects empty responses", () => {
  assert.throws(() => parseLlmResponse("   ", options), LlmParseError);
});

test("rejects non-object responses", () => {
  assert.throws(() => parseLlmResponse('["dog"]', options), LlmParseError);
  assert.throws(() => parseLlmResponse("42", options), LlmParseError);
});

test("rejects missing or wrong fields", () => {
  assert.throws(() => parseLlmResponse('{"tags":[]}', options), LlmParseError);
  assert.throws(() => parseLlmResponse('{"description":"x"}', options), LlmParseError);
  assert.throws(() => parseLlmResponse('{"description":1,"tags":[]}', options), LlmParseError);
  assert.throws(() => parseLlmResponse('{"description":"x","tags":"dog"}', options), LlmParseError);
  assert.throws(() => parseLlmResponse('{"description":"x","tags":[1]}', options), LlmParseError);
  assert.throws(() => parseLlmResponse('{"description":"","tags":[]}', options), LlmParseError);
});

test("normalizeTag sanitizes values", () => {
  assert.equal(normalizeTag("  #Hello/World  "), "hello-world");
  assert.equal(normalizeTag("A\t\tB"), "a b");
  assert.equal(normalizeTag("---"), "");
  assert.equal(normalizeTag("x".repeat(100), 10), "x".repeat(10));
  // Truncating must not leave a dangling separator behind.
  assert.equal(normalizeTag("hello-world-again-and-again", 12), "hello-world");
  assert.equal(normalizeTag("dog-cat", 4), "dog");
});

test("normalizeDescription collapses whitespace", () => {
  assert.equal(normalizeDescription("  a   b  ", 20), "a b");
});

const artFrame: Frame = { name: "art", priority: 0, trigger: "x", tags: [], threshold: 0.7 };
const memeFrame: Frame = { name: "meme", priority: 0, trigger: "y", tags: [], threshold: 0.7 };

test("keeps the old response shape working when no frames are configured", () => {
  const result = parseLlmResponse('{"description":"A dog.","tags":[],"frames":{"art":0.9}}', options);
  assert.deepEqual(result.frames, {});
});

test("normalizes configured frame scores", () => {
  const result = parseLlmResponse(
    '{"description":"A dog.","tags":[],"frames":{"art":0.9,"meme":"0.4","unknown":1}}',
    { ...options, frames: [artFrame, memeFrame] },
  );
  assert.deepEqual(result.frames, { art: 0.9, meme: 0.4 });
});

test("clamps frame scores and leaves an unscored frame out", () => {
  const result = parseLlmResponse('{"description":"A dog.","tags":[],"frames":{"art":1.7}}', {
    ...options,
    frames: [artFrame, memeFrame],
  });
  // "meme" is absent rather than 0: the model gave it no score at all, which the
  // log shows as "-" and the resolver refuses to match. deepStrictEqual compares
  // key sets, and the explicit key check says so out loud.
  assert.deepEqual(result.frames, { art: 1 });
  assert.deepEqual(Object.keys(result.frames), ["art"]);
});

test("treats an explicit null score as unscored", () => {
  const result = parseLlmResponse('{"description":"A dog.","tags":[],"frames":{"art":null}}', {
    ...options,
    frames: [artFrame],
  });
  assert.deepEqual(result.frames, {});
});

test("rejects a missing or malformed frames object when frames are configured", () => {
  assert.throws(
    () => parseLlmResponse('{"description":"A dog.","tags":[]}', { ...options, frames: [artFrame] }),
    /missing the "frames" object/,
  );
  assert.throws(
    () => parseLlmResponse('{"description":"A dog.","tags":[],"frames":[]}', { ...options, frames: [artFrame] }),
    /"frames" must be an object/,
  );
  assert.throws(
    () =>
      parseLlmResponse('{"description":"A dog.","tags":[],"frames":{"art":"high"}}', {
        ...options,
        frames: [artFrame],
      }),
    /frame "art" must be a number/,
  );
});

test("normalizeFrameScores is empty without frames", () => {
  assert.deepEqual(normalizeFrameScores({ art: 1 }, []), {});
});
