import type { Frame } from "./frames.js";

export class LlmParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmParseError";
  }
}

export interface ParsedLlmResult {
  description: string;
  tags: string[];
  /**
   * Confidence per configured frame, empty when no frames are configured. A frame
   * the model did not score is absent, so a missing key means "no opinion".
   */
  frames: Record<string, number | undefined>;
}

export interface ParseOptions {
  maxTags: number;
  maxDescriptionWords: number;
  maxTagLength: number;
  frames?: Frame[];
}

export function stripCodeFences(raw: string): string {
  const match = raw.match(/^\s*```(?:json|JSON)?\s*\n?([\s\S]*?)\n?\s*```\s*$/);
  return match?.[1] ?? raw;
}

function extractJsonObject(text: string): string | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return undefined;
  }
  return text.slice(start, end + 1);
}

export function normalizeTag(raw: string, maxLength = 64): string {
  let tag = raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/\//g, "-")
    .replace(/\s+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  tag = tag.replace(/^[-\s]+|[-\s]+$/g, "");
  if (tag.length > maxLength) {
    tag = tag.slice(0, maxLength);
  }
  // Truncating can expose a new trailing separator, so trim a second time.
  return tag.replace(/^[-\s]+|[-\s]+$/g, "");
}

function normalizeTags(raw: unknown[], options: ParseOptions): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new LlmParseError(`tags must be strings (got ${typeof entry})`);
    }
    const tag = normalizeTag(entry, options.maxTagLength);
    if (tag === "" || seen.has(tag)) {
      continue;
    }
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= options.maxTags) {
      break;
    }
  }
  return tags;
}

export function normalizeDescription(raw: string, maxWords: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed === "") {
    throw new LlmParseError("description is empty");
  }
  const words = collapsed.split(" ");
  if (words.length <= maxWords) {
    return collapsed;
  }
  const truncated = words.slice(0, maxWords).join(" ");
  return /[.!?]$/.test(truncated) ? truncated : `${truncated}.`;
}

function frameScore(name: string, value: unknown): number {
  if (value === undefined || value === null) {
    return 0;
  }
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed)) {
    throw new LlmParseError(`frame "${name}" must be a number between 0 and 1`);
  }
  return Math.min(1, Math.max(0, parsed));
}

export function normalizeFrameScores(raw: unknown, frames: Frame[]): Record<string, number | undefined> {
  if (frames.length === 0) {
    return {};
  }
  if (raw === undefined) {
    throw new LlmParseError('LLM response is missing the "frames" object');
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new LlmParseError('LLM response "frames" must be an object');
  }
  const object = raw as Record<string, unknown>;
  const scores: Record<string, number | undefined> = {};
  for (const frame of frames) {
    const value = object[frame.name];
    // A frame the model left out is not recorded at all. Filling it with 0 would
    // make "the model gave no opinion" indistinguishable from "no confidence",
    // and resolveFrameActions refuses to match an unscored frame anyway.
    if (value === undefined || value === null) {
      continue;
    }
    scores[frame.name] = frameScore(frame.name, value);
  }
  return scores;
}

export function parseLlmResponse(raw: string, options: ParseOptions): ParsedLlmResult {
  const cleaned = stripCodeFences(raw).trim();
  if (cleaned === "") {
    throw new LlmParseError("LLM returned an empty response");
  }

  let value: unknown;
  try {
    value = JSON.parse(cleaned);
  } catch {
    const candidate = extractJsonObject(cleaned);
    if (candidate === undefined) {
      throw new LlmParseError("LLM response is not valid JSON");
    }
    try {
      value = JSON.parse(candidate);
    } catch {
      throw new LlmParseError("LLM response is not valid JSON");
    }
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new LlmParseError("LLM response must be a JSON object");
  }

  const object = value as Record<string, unknown>;
  if (typeof object.description !== "string") {
    throw new LlmParseError('LLM response is missing a string "description"');
  }
  if (!Array.isArray(object.tags)) {
    throw new LlmParseError('LLM response is missing a "tags" array');
  }

  return {
    description: normalizeDescription(object.description, options.maxDescriptionWords),
    tags: normalizeTags(object.tags, options),
    frames: normalizeFrameScores(object.frames, options.frames ?? []),
  };
}
