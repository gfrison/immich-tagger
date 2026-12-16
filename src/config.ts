import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { FramesError, parseFramesList, type Frame } from "./frames.js";

export type ThumbnailSize = "thumbnail" | "preview" | "fullsize";
export type ScanOrder = "asc" | "desc";
/** Immich expects these lowercase on the wire. */
export type AssetVisibility = "archive" | "timeline" | "hidden" | "locked";

/** The configuration file, resolved from the working directory. */
export const CONFIG_FILE = "config.yaml";

export interface Config {
  immichHome: string;
  immichToken: string;
  immichTimeoutMs: number;
  llmBaseUrl: string;
  llmModel: string | undefined;
  llmApiKey: string | undefined;
  llmPromptFile: string;
  /** Frames the model scores for every image; empty means no frames. */
  frames: Frame[];
  llmMaxTokens: number;
  llmTimeoutMs: number;
  llmTemperature: number | undefined;
  /** How many assets (and LLM requests) may be in flight at once. */
  llmConcurrency: number;
  /** Sent as `reasoning_effort`; "none" (the default) turns thinking off. */
  llmReasoningEffort: string | undefined;
  /** Merged into the request as `chat_template_kwargs`, e.g. {enable_thinking: false}. */
  llmChatTemplateKwargs: Record<string, unknown> | undefined;
  thumbnailSize: ThumbnailSize;
  runningFile: string;
  pendingDir: string;
  maxAttempts: number;
  scanOrder: ScanOrder;
  stopOnVisitedBucket: boolean;
  maxBuckets: number | undefined;
  assetTypes: string[];
  visibility: AssetVisibility | undefined;
  httpMaxRetries: number;
  retryBaseMs: number;
  tagVocabLimit: number;
  maxTags: number;
  maxDescriptionWords: number;
  maxTagLength: number;
  overwriteDescription: boolean;
  dryRun: boolean;
  /** Metadata key holding the processing version. */
  versionKey: string;
  /** Processing version written to every asset; raise it to reprocess. */
  taggerVersion: number;
}

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => ` - ${issue}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

function firstDefined(env: NodeJS.ProcessEnv, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value !== "") {
      return value;
    }
  }
  return undefined;
}

function required(env: NodeJS.ProcessEnv, names: string[], issues: string[]): string {
  const value = firstDefined(env, names);
  if (value === undefined) {
    issues.push(`missing required environment variable ${names[0]}`);
    return "";
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function show(value: unknown): string {
  return value === undefined ? "unset" : JSON.stringify(value);
}

/** Top-level config.yaml keys, in documentation order. */
const CONFIG_KEYS = [
  "immich_url",
  "llm_base_url",
  "llm_model",
  "llm_api_key",
  "llm_prompt_file",
  "llm_max_tokens",
  "llm_timeout_ms",
  "llm_temperature",
  "reasoning_effort",
  "chat_template_kwargs",
  "llm_concurrency",
  "thumbnail_size",
  "tagger_version",
  "version_key",
  "frames",
  "scan_order",
  "stop_on_visited_bucket",
  "max_buckets",
  "asset_types",
  "asset_visibility",
  "immich_timeout_ms",
  "http_max_retries",
  "retry_base_ms",
  "tag_vocab_limit",
  "max_tags",
  "max_description_words",
  "max_tag_length",
  "overwrite_description",
  "dry_run",
  "running_file",
  "pending_dir",
  "max_attempts",
] as const;

const CONFIG_KEY_SET = new Set<string>(CONFIG_KEYS);

/**
 * Root config keys an environment variable can override, with the kind used to
 * convert the raw string. The variable name is the uppercased key (LLM_BASE_URL
 * overrides llm_base_url). Structured keys (frames, asset_types,
 * chat_template_kwargs) have no environment override.
 */
const ENV_OVERRIDES: Readonly<Record<string, "string" | "int" | "float" | "bool">> = {
  immich_url: "string",
  llm_base_url: "string",
  llm_model: "string",
  llm_api_key: "string",
  llm_prompt_file: "string",
  llm_max_tokens: "int",
  llm_timeout_ms: "int",
  llm_temperature: "float",
  reasoning_effort: "string",
  llm_concurrency: "int",
  thumbnail_size: "string",
  tagger_version: "int",
  version_key: "string",
  scan_order: "string",
  stop_on_visited_bucket: "bool",
  max_buckets: "int",
  asset_visibility: "string",
  immich_timeout_ms: "int",
  http_max_retries: "int",
  retry_base_ms: "int",
  tag_vocab_limit: "int",
  max_tags: "int",
  max_description_words: "int",
  max_tag_length: "int",
  overwrite_description: "bool",
  dry_run: "bool",
  running_file: "string",
  pending_dir: "string",
  max_attempts: "int",
};

/** Converts one environment override to the type its config key expects, or records an issue. */
function envOverride(
  name: string,
  kind: "string" | "int" | "float" | "bool",
  raw: string,
  issues: string[],
): unknown {
  if (kind === "string") {
    // The field readers trim and reject empty strings.
    return raw;
  }
  const trimmed = raw.trim();
  if (kind === "bool") {
    const lower = trimmed.toLowerCase();
    if (lower === "true" || lower === "false") {
      return lower === "true";
    }
    issues.push(`${name} must be true or false (got ${show(raw)})`);
    return undefined;
  }
  const num = Number(trimmed);
  if (kind === "int") {
    if (trimmed === "" || !Number.isInteger(num)) {
      issues.push(`${name} must be an integer (got ${show(raw)})`);
      return undefined;
    }
    return num;
  }
  if (trimmed === "" || !Number.isFinite(num)) {
    issues.push(`${name} must be a number (got ${show(raw)})`);
    return undefined;
  }
  return num;
}

/** The file document with environment overrides applied on top. */
function applyEnvOverrides(
  doc: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  issues: string[],
): Record<string, unknown> {
  const settings: Record<string, unknown> = { ...doc };
  for (const [key, kind] of Object.entries(ENV_OVERRIDES)) {
    const name = key.toUpperCase();
    const raw = env[name];
    if (raw === undefined || raw === "") {
      continue;
    }
    const value = envOverride(name, kind, raw, issues);
    if (value !== undefined) {
      settings[key] = value;
    }
  }
  return settings;
}

// Field readers for the parsed YAML document. YAML gives real types, so every
// reader type-checks instead of coercing strings.

function stringField(
  doc: Record<string, unknown>,
  key: string,
  issues: string[],
): string | undefined {
  const value = doc[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    issues.push(`${key} must be a non-empty string (got ${show(value)})`);
    return undefined;
  }
  return value.trim();
}

function intField(
  doc: Record<string, unknown>,
  key: string,
  fallback: number,
  issues: string[],
  min: number,
): number {
  const value = doc[key];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    issues.push(`${key} must be an integer >= ${min} (got ${show(value)})`);
    return fallback;
  }
  return value;
}

function optionalIntField(
  doc: Record<string, unknown>,
  key: string,
  issues: string[],
): number | undefined {
  const value = doc[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    issues.push(`${key} must be an integer >= 1 (got ${show(value)})`);
    return undefined;
  }
  return value;
}

function floatField(
  doc: Record<string, unknown>,
  key: string,
  issues: string[],
): number | undefined {
  const value = doc[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    issues.push(`${key} must be a number (got ${show(value)})`);
    return undefined;
  }
  return value;
}

function boolField(
  doc: Record<string, unknown>,
  key: string,
  fallback: boolean,
  issues: string[],
): boolean {
  const value = doc[key];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    issues.push(`${key} must be true or false (got ${show(value)})`);
    return fallback;
  }
  return value;
}

function enumField<T extends string>(
  doc: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  fallback: T,
  issues: string[],
): T {
  const value = doc[key];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "string") {
    issues.push(`${key} must be one of ${allowed.join(", ")} (got ${show(value)})`);
    return fallback;
  }
  const normalized = value.trim().toLowerCase() as T;
  if (!allowed.includes(normalized)) {
    issues.push(`${key} must be one of ${allowed.join(", ")} (got ${show(value)})`);
    return fallback;
  }
  return normalized;
}

export function normalizeImmichHome(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  url.search = "";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = /\/api$/i.test(path) ? path : `${path}/api`;
  return url.toString().replace(/\/$/, "");
}

export function normalizeLlmBaseUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  url.search = "";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path === "" ? "/v1" : path;
  return url.toString().replace(/\/$/, "");
}

const THUMBNAIL_SIZES: ThumbnailSize[] = ["thumbnail", "preview", "fullsize"];
const ASSET_TYPES = new Set(["IMAGE", "VIDEO", "AUDIO", "OTHER"]);
const VISIBILITIES = new Set<AssetVisibility>(["archive", "timeline", "hidden", "locked"]);

/**
 * Validates the parsed config.yaml document plus the environment. The Immich
 * API key comes from the environment; every scalar root setting can be
 * overridden by an uppercased environment variable.
 */
export function parseConfig(env: NodeJS.ProcessEnv = process.env, file: unknown = {}): Config {
  const issues: string[] = [];

  // An empty file (parseYaml yields null) is legal: every setting takes its default.
  let doc: Record<string, unknown>;
  if (file === undefined || file === null) {
    doc = {};
  } else if (isRecord(file)) {
    doc = file;
  } else {
    throw new ConfigError([`${CONFIG_FILE} must be a mapping of settings`]);
  }

  for (const key of Object.keys(doc)) {
    if (!CONFIG_KEY_SET.has(key)) {
      issues.push(`unknown key "${key}" in ${CONFIG_FILE} (allowed: ${CONFIG_KEYS.join(", ")})`);
    }
  }

  // Environment variables override the root properties of the file. The
  // Immich API key stays environment-only.
  const settings = applyEnvOverrides(doc, env, issues);

  let immichHomeRaw = "";
  if (settings.immich_url === undefined || settings.immich_url === null) {
    issues.push("missing immich_url: set it in config.yaml or the IMMICH_URL environment variable");
  } else {
    immichHomeRaw = stringField(settings, "immich_url", issues) ?? "";
  }
  const immichToken = required(env, ["HIMMICH_API_TOKEN", "IMMICH_API_TOKEN"], issues);

  let immichHome = "";
  if (immichHomeRaw) {
    try {
      immichHome = normalizeImmichHome(immichHomeRaw);
    } catch {
      issues.push(`immich_url is not a valid URL (got "${immichHomeRaw}")`);
    }
  }

  const llmBaseRaw = stringField(settings, "llm_base_url", issues) ?? "http://127.0.0.1:8080";
  let llmBaseUrl = "";
  try {
    llmBaseUrl = normalizeLlmBaseUrl(llmBaseRaw);
  } catch {
    issues.push(`llm_base_url is not a valid URL (got "${llmBaseRaw}")`);
  }

  const thumbnailSize = enumField(
    settings,
    "thumbnail_size",
    THUMBNAIL_SIZES,
    "thumbnail",
    issues,
  );

  const scanOrder = enumField(settings, "scan_order", ["asc", "desc"] as const, "desc", issues);

  let assetTypes: string[] = ["IMAGE"];
  const rawAssetTypes = settings.asset_types;
  if (rawAssetTypes !== undefined && rawAssetTypes !== null) {
    if (!Array.isArray(rawAssetTypes) || rawAssetTypes.some((entry) => typeof entry !== "string")) {
      issues.push(`asset_types must be a list of strings (got ${show(rawAssetTypes)})`);
    } else {
      const types = rawAssetTypes
        .map((value) => value.trim().toUpperCase())
        .filter(Boolean);
      let known = true;
      for (const type of types) {
        if (!ASSET_TYPES.has(type)) {
          issues.push(`asset_types contains unknown type "${type}" (allowed: ${[...ASSET_TYPES].join(", ")})`);
          known = false;
        }
      }
      if (known && types.length > 0) {
        assetTypes = types;
      }
    }
  }

  // "all" means no visibility filter; anything else must be a known visibility.
  let visibility: AssetVisibility | undefined = "timeline";
  const rawVisibility = settings.asset_visibility;
  if (rawVisibility !== undefined && rawVisibility !== null) {
    if (typeof rawVisibility !== "string") {
      issues.push(
        `asset_visibility must be one of all, ${[...VISIBILITIES].join(", ")} (got ${show(rawVisibility)})`,
      );
    } else {
      const normalized = rawVisibility.trim().toLowerCase();
      if (normalized === "all") {
        visibility = undefined;
      } else if (VISIBILITIES.has(normalized as AssetVisibility)) {
        visibility = normalized as AssetVisibility;
      } else {
        issues.push(
          `asset_visibility must be one of all, ${[...VISIBILITIES].join(", ")} (got ${show(rawVisibility)})`,
        );
      }
    }
  }

  const maxBuckets = optionalIntField(settings, "max_buckets", issues);

  const immichTimeoutMs = intField(settings, "immich_timeout_ms", 30_000, issues, 1);
  const llmMaxTokens = intField(settings, "llm_max_tokens", 300, issues, 1);
  const llmTimeoutMs = intField(settings, "llm_timeout_ms", 120_000, issues, 1);
  const llmTemperature = floatField(settings, "llm_temperature", issues);
  const llmConcurrency = intField(settings, "llm_concurrency", 1, issues, 1);
  const llmReasoningEffort = stringField(settings, "reasoning_effort", issues) ?? "none";

  let llmChatTemplateKwargs: Record<string, unknown> | undefined;
  const kwargs = settings.chat_template_kwargs;
  if (kwargs !== undefined && kwargs !== null) {
    if (isRecord(kwargs)) {
      llmChatTemplateKwargs = kwargs;
    } else {
      issues.push(`chat_template_kwargs must be a mapping (got ${show(kwargs)})`);
    }
  }

  const httpMaxRetries = intField(settings, "http_max_retries", 3, issues, 0);
  const retryBaseMs = intField(settings, "retry_base_ms", 500, issues, 1);
  const tagVocabLimit = intField(settings, "tag_vocab_limit", 200, issues, 0);
  const maxTags = intField(settings, "max_tags", 10, issues, 1);
  const maxDescriptionWords = intField(settings, "max_description_words", 20, issues, 1);
  const maxTagLength = intField(settings, "max_tag_length", 64, issues, 1);
  const taggerVersion = intField(settings, "tagger_version", 1, issues, 1);
  const maxAttempts = intField(settings, "max_attempts", 3, issues, 1);
  const stopOnVisitedBucket = boolField(settings, "stop_on_visited_bucket", true, issues);
  const overwriteDescription = boolField(settings, "overwrite_description", false, issues);
  const dryRun = boolField(settings, "dry_run", false, issues);

  let frames: Frame[] = [];
  const rawFrames = settings.frames;
  if (rawFrames !== undefined && rawFrames !== null) {
    try {
      frames = parseFramesList(rawFrames);
    } catch (error) {
      if (error instanceof FramesError) {
        issues.push(`frames: ${error.message}`);
      } else {
        throw error;
      }
    }
  }

  const llmModel = stringField(settings, "llm_model", issues);
  const llmApiKey = stringField(settings, "llm_api_key", issues);
  const llmPromptFile = stringField(settings, "llm_prompt_file", issues) ?? "prompts/tag-image.md";
  const runningFile = stringField(settings, "running_file", issues) ?? ".running";
  const pendingDir = stringField(settings, "pending_dir", issues) ?? ".pending";
  const versionKey = stringField(settings, "version_key", issues) ?? "immich-tagger:version";

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }

  return {
    immichHome,
    immichToken,
    immichTimeoutMs,
    llmBaseUrl,
    llmModel,
    llmApiKey,
    llmPromptFile,
    frames,
    llmMaxTokens,
    llmTimeoutMs,
    llmTemperature,
    llmConcurrency,
    llmReasoningEffort,
    llmChatTemplateKwargs,
    thumbnailSize,
    runningFile,
    pendingDir,
    maxAttempts,
    scanOrder,
    stopOnVisitedBucket,
    maxBuckets,
    assetTypes,
    visibility,
    httpMaxRetries,
    retryBaseMs,
    tagVocabLimit,
    maxTags,
    maxDescriptionWords,
    maxTagLength,
    overwriteDescription,
    dryRun,
    versionKey,
    taggerVersion,
  };
}

/**
 * Reads and parses the configuration file. A missing file is a fatal error:
 * there are no built-in fallbacks for the settings themselves.
 */
export async function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  path: string = CONFIG_FILE,
): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ConfigError([`config file not found: ${path} (create it in the working directory)`]);
    }
    throw new ConfigError([`could not read config file ${path}: ${(error as Error).message}`]);
  }
  let document: unknown;
  try {
    document = parseYaml(text);
  } catch (error) {
    throw new ConfigError([`invalid YAML in ${path}: ${(error as Error).message}`]);
  }
  return parseConfig(env, document);
}