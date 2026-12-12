import assert from "node:assert/strict";
import { test } from "node:test";
import type { Frame } from "../src/frames.js";
import { buildPrompt, FRAMES_PLACEHOLDER } from "../src/prompt.js";

test("returns the base prompt when there is no context", () => {
  assert.equal(buildPrompt("Base prompt.\n", { vocabLimit: 10 }), "Base prompt.\n");
});

test("appends the existing tag vocabulary capped at the limit", () => {
  const prompt = buildPrompt("Base.", {
    existingTags: ["dog", "park", "sunset", "cat"],
    vocabLimit: 2,
  });
  assert.match(prompt, /Existing tags/);
  assert.match(prompt, /dog, park/);
  assert.doesNotMatch(prompt, /sunset/);
  assert.match(prompt, /Base\.\n\nExisting tags/);
});

test("omits the vocabulary when the limit is zero", () => {
  const prompt = buildPrompt("Base.", { existingTags: ["dog"], vocabLimit: 0 });
  assert.doesNotMatch(prompt, /Existing tags/);
});

test("includes location context when provided", () => {
  const prompt = buildPrompt("Base.", { vocabLimit: 10, location: "Milan, Lombardy, Italy" });
  assert.match(prompt, /Location context \(from photo GPS metadata\): Milan, Lombardy, Italy\./);
  assert.match(prompt, /Use it only to interpret the scene/);
});

test("omits location when undefined and flattens newlines in tags", () => {
  const prompt = buildPrompt("Base.", {
    vocabLimit: 10,
    existingTags: ["weird\nname"],
    location: undefined,
  });
  assert.doesNotMatch(prompt, /Location context/);
  assert.match(prompt, /weird name/);
});

const artFrame: Frame = {
  name: "art",
  priority: 10,
  trigger: "A painting\nor drawing",
  tags: [],
  threshold: 0.7,
};

test("replaces the frames placeholder with the frame block", () => {
  const prompt = buildPrompt(`Base.\n\n${FRAMES_PLACEHOLDER}\n`, { vocabLimit: 10, frames: [artFrame] });
  assert.doesNotMatch(prompt, /\{\{FRAMES_BLOCK\}\}/);
  assert.match(prompt, /## Frames/);
  assert.match(prompt, /- "art": A painting or drawing/);
});

test("appends the frame block when the template has no placeholder", () => {
  const prompt = buildPrompt("Base.", { vocabLimit: 10, frames: [artFrame] });
  assert.match(prompt, /Base\.\n\n## Frames/);
});

test("removes the placeholder and its blank lines when no frames are configured", () => {
  const prompt = buildPrompt(`Base.\n\n${FRAMES_PLACEHOLDER}\n\nTail.`, { vocabLimit: 10 });
  assert.equal(prompt, "Base.\n\nTail.\n");
});
