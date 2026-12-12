import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FramesError,
  frameActionNeeds,
  framePromptBlock,
  parseFramesYaml,
  resolveFrameActions,
  type Frame,
} from "../src/frames.js";

const minimal = `
frames:
  - name: art
    trigger: "Artistic image"
`;

/** Most tests only care about the frame list, not the file version. */
const parseFramesFile = parseFramesYaml;
function parseFrames(text: string): Frame[] {
  return parseFramesFile(text).frames;
}

test("leaves the version unset when the file does not set one", () => {
  assert.equal(parseFramesFile(minimal).version, undefined);
  assert.equal(parseFramesFile("frames: []").version, undefined);
});

test("parses an explicit version", () => {
  assert.equal(parseFramesFile("version: 3\nframes: []").version, 3);
});

test("rejects an invalid version", () => {
  for (const version of ["0", "-1", "1.5", '"one"']) {
    assert.throws(
      () => parseFramesFile(`version: ${version}\nframes: []`),
      /"version" must be a positive integer/,
    );
  }
});

test("parses a minimal frame and applies defaults", () => {
  assert.deepEqual(parseFrames(minimal), [
    {
      name: "art",
      priority: 0,
      trigger: "Artistic image",
      album: undefined,
      archive: undefined,
      tags: [],
      delete: undefined,
      threshold: 0.7,
    },
  ]);
});

test("parses every field", () => {
  const frames = parseFrames(`
frames:
  - name: screenshot
    priority: 20
    trigger: "A UI screen"
    album: screenshots
    archive: true
    tags: [screen, ui]
    delete: false
    threshold: 0.55
`);
  assert.deepEqual(frames[0], {
    name: "screenshot",
    priority: 20,
    trigger: "A UI screen",
    album: "screenshots",
    archive: true,
    tags: ["screen", "ui"],
    delete: false,
    threshold: 0.55,
  });
});

test("allows an empty frames list", () => {
  assert.deepEqual(parseFrames("frames: []"), []);
});

test("allows a file that only carries the version", () => {
  assert.deepEqual(parseFramesYaml("version: 3"), { version: 3, frames: [] });
  assert.deepEqual(parseFramesYaml("version: 3\nframes:"), { version: 3, frames: [] });
  assert.throws(() => parseFramesYaml("frames: art"), /"frames" must be a list/);
});

test("rejects malformed YAML", () => {
  assert.throws(() => parseFrames("frames: [unclosed"), FramesError);
});

test("rejects a wrong root shape", () => {
  assert.throws(() => parseFrames("- art\n- meme"), /mapping with a "frames" list/);
  assert.throws(() => parseFrames("frames: art"), /"frames" must be a list/);
  assert.throws(() => parseFrames("frames: []\nextra: 1"), /unknown top-level key/);
});

test("requires name and trigger", () => {
  assert.throws(() => parseFrames("frames:\n  - trigger: x"), /"name" is required/);
  assert.throws(() => parseFrames("frames:\n  - name: art"), /"trigger" is required/);
  assert.throws(() => parseFrames('frames:\n  - name: art\n    trigger: "  "'), /"trigger" is required/);
});

test("requires lowercase slug names that are unique", () => {
  assert.throws(
    () => parseFrames('frames:\n  - name: "Family Photos"\n    trigger: x'),
    /lowercase slug/,
  );
  assert.throws(() => parseFrames('frames:\n  - name: Art\n    trigger: x'), /lowercase slug/);
  assert.throws(
    () => parseFrames("frames:\n  - name: art\n    trigger: a\n  - name: art\n    trigger: b"),
    /duplicate frame name "art"/,
  );
});

test("rejects unknown keys and bad field types", () => {
  assert.throws(
    () => parseFrames("frames:\n  - name: art\n    trigger: x\n    thresold: 0.5"),
    /unknown key "thresold"/,
  );
  for (const threshold of ["-0.1", "0", "1.5", '"high"']) {
    assert.throws(
      () => parseFrames(`frames:\n  - name: art\n    trigger: x\n    threshold: ${threshold}`),
      /"threshold" must be a number greater than 0 and at most 1/,
    );
  }
  assert.throws(
    () => parseFrames('frames:\n  - name: art\n    trigger: x\n    priority: "high"'),
    /"priority" must be an integer/,
  );
  assert.throws(
    () => parseFrames("frames:\n  - name: art\n    trigger: x\n    archive: maybe"),
    /"archive" must be true or false/,
  );
  assert.throws(
    () => parseFrames("frames:\n  - name: art\n    trigger: x\n    delete: 1"),
    /"delete" must be true or false/,
  );
  assert.throws(
    () => parseFrames("frames:\n  - name: art\n    trigger: x\n    album: 3"),
    /"album" must be a non-empty string/,
  );
  assert.throws(
    () => parseFrames("frames:\n  - name: art\n    trigger: x\n    tags: art"),
    /"tags" must be a list of strings/,
  );
  assert.throws(
    () => parseFrames("frames:\n  - name: art\n    trigger: x\n    tags: [art, 3]"),
    /every tag must be a non-empty string/,
  );
});

test("deduplicates frame tags case-insensitively", () => {
  const frames = parseFrames("frames:\n  - name: art\n    trigger: x\n    tags: [Art, art, paint]");
  assert.deepEqual(frames[0]?.tags, ["Art", "paint"]);
});

test("the prompt block is empty without frames and lists each trigger once", () => {
  assert.equal(framePromptBlock([]), "");
  const block = framePromptBlock([
    { name: "art", priority: 0, trigger: "  A painting\nor drawing ", tags: [], threshold: 0.7 },
  ]);
  assert.match(block, /## Frames/);
  assert.match(block, /0\.90-1\.00: unmistakable match/);
  assert.match(block, /Score each frame independently/);
  assert.match(block, /- "art": A painting or drawing/);
});

function frame(overrides: Partial<Frame> & { name: string }): Frame {
  return { priority: 0, trigger: "x", tags: [], threshold: 0.7, ...overrides };
}

test("resolves no actions when nothing reaches its threshold", () => {
  const actions = resolveFrameActions([frame({ name: "art", album: "art" })], { art: 0.69 });
  assert.deepEqual(actions, { matched: [], tags: [], album: undefined, archive: undefined, delete: undefined });
});

test("a score exactly at the threshold matches", () => {
  const actions = resolveFrameActions([frame({ name: "art", threshold: 0.7 })], { art: 0.7 });
  assert.deepEqual(actions.matched.map((match) => match.frame.name), ["art"]);
});

test("a frame the model never scored does not match, not even at the lowest threshold", () => {
  const frames = [
    // threshold 0 built by hand: the YAML parser rejects it, so the resolver has
    // to be safe on its own. A missing score must never be read as a 0.
    frame({ name: "art", threshold: 0, album: "art", archive: true }),
    frame({ name: "junk", threshold: 0, delete: true }),
  ];
  for (const scores of [{}, { unrelated: 1 }, { art: undefined }]) {
    const actions = resolveFrameActions(frames, scores);
    assert.deepEqual(actions.matched, []);
    assert.deepEqual(actions.tags, []);
    assert.equal(actions.album, undefined);
    assert.equal(actions.archive, undefined);
    assert.equal(actions.delete, undefined);
  }
  // An explicit 0 still matches a 0 threshold, so the guard is about the score
  // being present at all, not about its value.
  assert.deepEqual(
    resolveFrameActions(frames, { art: 0, junk: 0 }).matched.map((match) => match.frame.name),
    ["art", "junk"],
  );
});

test("higher priority wins, with file order breaking ties", () => {
  const frames = [
    frame({ name: "low", priority: 1, album: "low", archive: false }),
    frame({ name: "high-a", priority: 10, album: "high-a", archive: true }),
    frame({ name: "high-b", priority: 10, album: "high-b" }),
  ];
  const actions = resolveFrameActions(frames, { low: 0.9, "high-a": 0.9, "high-b": 0.9 });
  assert.equal(actions.album, "high-a");
  assert.equal(actions.archive, true);
});

test("only explicit properties compete; omitted ones fall through", () => {
  const frames = [
    frame({ name: "high", priority: 10 }),
    frame({ name: "low", priority: 1, archive: true, album: "low" }),
  ];
  const actions = resolveFrameActions(frames, { high: 0.9, low: 0.9 });
  assert.equal(actions.archive, true);
  assert.equal(actions.album, "low");
});

test("unions and dedupes tags from every matching frame", () => {
  const frames = [
    frame({ name: "a", tags: ["Art", "paint"] }),
    frame({ name: "b", tags: ["art", "museum"] }),
  ];
  const actions = resolveFrameActions(frames, { a: 0.9, b: 0.9 });
  assert.deepEqual(actions.tags, ["Art", "paint", "museum"]);
});

test("delete short-circuits album and archive", () => {
  const frames = [
    frame({ name: "junk", priority: 20, delete: true }),
    frame({ name: "art", priority: 10, album: "art", archive: true }),
  ];
  const actions = resolveFrameActions(frames, { junk: 0.9, art: 0.9 });
  assert.equal(actions.delete, true);
  assert.equal(actions.album, undefined);
  assert.equal(actions.archive, undefined);
});

test("an explicit delete:false still lets archive and album through", () => {
  const frames = [
    frame({ name: "keep", priority: 10, delete: false }),
    frame({ name: "art", priority: 1, album: "art", archive: true }),
  ];
  const actions = resolveFrameActions(frames, { keep: 0.9, art: 0.9 });
  assert.equal(actions.delete, false);
  assert.equal(actions.album, "art");
  assert.equal(actions.archive, true);
});

test("reports which optional permissions the frames may need", () => {
  assert.deepEqual(frameActionNeeds([]), { album: false, delete: false });
  assert.deepEqual(
    frameActionNeeds([frame({ name: "a", album: "x" }), frame({ name: "b", delete: false })]),
    { album: true, delete: false },
  );
  assert.deepEqual(frameActionNeeds([frame({ name: "a", delete: true })]), {
    album: false,
    delete: true,
  });
});
