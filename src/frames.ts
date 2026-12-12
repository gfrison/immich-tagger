import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";

export class FramesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FramesError";
  }
}

export interface Frame {
  /** Unique lowercase slug; also the key in the LLM's `frames` object. */
  name: string;
  /** Higher wins when two matching frames disagree. */
  priority: number;
  /** The visual condition the frame describes, injected into the prompt. */
  trigger: string;
  /** Album to file the asset into. Omitted means no album. */
  album?: string;
  /** Omitted means the frame has no opinion. */
  archive?: boolean;
  /** Extra tags attached when the frame matches. */
  tags: string[];
  /** Omitted means the frame has no opinion. */
  delete?: boolean;
  /** Minimum confidence for the frame to match. Always greater than 0. */
  threshold: number;
}

export const DEFAULT_FRAME_THRESHOLD = 0.7;

/** The frames file content: an optional processing version plus the frames. */
export interface FramesConfig {
  /** Assets already marked with this version (or newer) are skipped. Undefined falls back to TAGGER_VERSION. */
  version?: number;
  frames: Frame[];
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const FRAME_KEYS = new Set([
  "name",
  "priority",
  "trigger",
  "album",
  "archive",
  "tags",
  "delete",
  "threshold",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function optionalString(value: unknown, where: string, key: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new FramesError(`${where}: "${key}" must be a non-empty string`);
  }
  return value.trim();
}

function optionalBoolean(value: unknown, where: string, key: string): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new FramesError(`${where}: "${key}" must be true or false`);
  }
  return value;
}

function integerValue(value: unknown, where: string): number {
  if (value === undefined || value === null) {
    return 0;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new FramesError(`${where}: "priority" must be an integer`);
  }
  return value;
}

function thresholdValue(value: unknown, where: string): number {
  if (value === undefined || value === null) {
    return DEFAULT_FRAME_THRESHOLD;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new FramesError(`${where}: "threshold" must be a number greater than 0 and at most 1`);
  }
  return value;
}

function tagList(value: unknown, where: string): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new FramesError(`${where}: "tags" must be a list of strings`);
  }
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new FramesError(`${where}: every tag must be a non-empty string`);
    }
    const tag = entry.trim();
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(tag);
    }
  }
  return tags;
}

function parseFrame(entry: unknown, index: number, seen: Set<string>): Frame {
  const where = `frames[${index}]`;
  if (!isRecord(entry)) {
    throw new FramesError(`${where} must be a mapping`);
  }
  for (const key of Object.keys(entry)) {
    if (!FRAME_KEYS.has(key)) {
      throw new FramesError(
        `${where}: unknown key "${key}" (allowed: ${[...FRAME_KEYS].join(", ")})`,
      );
    }
  }

  const rawName = entry.name;
  if (typeof rawName !== "string" || rawName.trim() === "") {
    throw new FramesError(`${where}: "name" is required`);
  }
  const name = rawName.trim();
  if (!NAME_PATTERN.test(name)) {
    throw new FramesError(
      `${where}: name "${name}" must be a lowercase slug matching ${NAME_PATTERN}`,
    );
  }
  if (seen.has(name)) {
    throw new FramesError(`${where}: duplicate frame name "${name}"`);
  }
  seen.add(name);

  const rawTrigger = entry.trigger;
  if (typeof rawTrigger !== "string" || rawTrigger.trim() === "") {
    throw new FramesError(`${where}: "trigger" is required`);
  }

  return {
    name,
    priority: integerValue(entry.priority, where),
    trigger: rawTrigger.trim(),
    album: optionalString(entry.album, where, "album"),
    archive: optionalBoolean(entry.archive, where, "archive"),
    tags: tagList(entry.tags, where),
    delete: optionalBoolean(entry.delete, where, "delete"),
    threshold: thresholdValue(entry.threshold, where),
  };
}

function versionValue(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new FramesError('"version" must be a positive integer');
  }
  return value;
}

/** Validates a `frames:` list from any source (config.yaml or a frames file). */
export function parseFramesList(value: unknown): Frame[] {
  if (!Array.isArray(value)) {
    throw new FramesError('"frames" must be a list');
  }
  const seen = new Set<string>();
  return value.map((entry, index) => parseFrame(entry, index, seen));
}

export function parseFramesYaml(text: string): FramesConfig {
  let document: unknown;
  try {
    document = parseYaml(text);
  } catch (error) {
    throw new FramesError(`invalid YAML: ${(error as Error).message}`);
  }
  if (!isRecord(document)) {
    throw new FramesError('frames file must be a mapping with a "frames" list');
  }
  for (const key of Object.keys(document)) {
    if (key !== "frames" && key !== "version") {
      throw new FramesError(
        `unknown top-level key "${key}" (only "frames" and "version" are allowed)`,
      );
    }
  }
  const rawFrames = document.frames;
  // An omitted "frames" list is legal: a file may carry only the version.
  const frames =
    rawFrames === undefined || rawFrames === null ? [] : parseFramesList(rawFrames);
  return {
    version: versionValue(document.version),
    frames,
  };
}

export async function loadFrames(path: string): Promise<FramesConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new FramesError(`could not read frames file ${path}: ${(error as Error).message}`);
  }
  return parseFramesYaml(text);
}

/** The prompt section for the frames, or "" when none are configured. */
export function framePromptBlock(frames: Frame[]): string {
  if (frames.length === 0) {
    return "";
  }
  return [
    "## Frames",
    "",
    "Score every frame below from 0.0 to 1.0:",
    "- 0.90-1.00: unmistakable match",
    "- 0.70-0.89: clear match, only minor doubt",
    "- 0.40-0.69: partial or ambiguous",
    "- 0.00-0.39: no match",
    "",
    "Judge only what is visible in the image. Text in the image counts as content.",
    "Score each frame independently: several frames can match the same image.",
    "Frame names are labels, not hints, so do not force a match because a name sounds plausible.",
    "Do not apply any threshold yourself - report the confidence for every frame.",
    "",
    ...frames.map((frame) => `- "${frame.name}": ${oneLine(frame.trigger)}`),
  ].join("\n");
}

export interface FrameMatch {
  frame: Frame;
  score: number;
}

export interface FrameActions {
  /** Matching frames, highest priority first (file order breaks ties). */
  matched: FrameMatch[];
  /** Union of the tags of every matching frame. */
  tags: string[];
  /** Highest-priority explicit album, unless the asset is being deleted. */
  album?: string;
  /** Highest-priority explicit archive value, unless the asset is being deleted. */
  archive?: boolean;
  /** Highest-priority explicit delete value. */
  delete?: boolean;
}

function pick<K extends "album" | "archive" | "delete">(
  matches: FrameMatch[],
  key: K,
): Frame[K] {
  for (const match of matches) {
    if (match.frame[key] !== undefined) {
      return match.frame[key];
    }
  }
  return undefined;
}

export function resolveFrameActions(
  frames: Frame[],
  scores: Record<string, number | undefined>,
): FrameActions {
  const matched = frames
    .map((frame, index) => ({ frame, index, score: scores[frame.name] }))
    // A frame the model never scored cannot match. Falling back to 0 here would
    // make a frame with the lowest threshold match every image, including one
    // that only says "delete".
    .filter(
      (entry): entry is { frame: Frame; index: number; score: number } =>
        typeof entry.score === "number" && Number.isFinite(entry.score) && entry.score >= entry.frame.threshold,
    )
    .sort((a, b) => b.frame.priority - a.frame.priority || a.index - b.index)
    .map(({ frame, score }) => ({ frame, score }));

  const seen = new Set<string>();
  const tags: string[] = [];
  for (const { frame } of matched) {
    for (const tag of frame.tags) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        tags.push(tag);
      }
    }
  }

  const remove = pick(matched, "delete");
  return {
    matched,
    tags,
    delete: remove,
    // A deleted asset needs no album or archive change.
    album: remove === true ? undefined : pick(matched, "album"),
    archive: remove === true ? undefined : pick(matched, "archive"),
  };
}

/** Which optional Immich permissions the configured frames may need. */
export function frameActionNeeds(frames: Frame[]): { album: boolean; delete: boolean } {
  return {
    album: frames.some((frame) => frame.album !== undefined),
    delete: frames.some((frame) => frame.delete === true),
  };
}
