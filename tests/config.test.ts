import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CONFIG_FILE,
  ConfigError,
  loadConfig,
  normalizeImmichHome,
  normalizeLlmBaseUrl,
  parseConfig,
} from "../src/config.js";

const required = { IMMICH_URL: "http://immich.local:2283", HIMMICH_API_TOKEN: "secret" };

test("requires immich_url and the API token", () => {
  assert.throws(
    () => parseConfig({}, {}),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /missing immich_url/);
      assert.match(error.message, /HIMMICH_API_TOKEN/);
      return true;
    },
  );
});

test("reads immich_url from the config file", () => {
  const config = parseConfig({ HIMMICH_API_TOKEN: "secret" }, { immich_url: "http://immich.local:2283" });
  assert.equal(config.immichHome, "http://immich.local:2283/api");
  assert.equal(config.immichToken, "secret");
});

test("accepts IMMICH_API_TOKEN as a token fallback", () => {
  const config = parseConfig({ IMMICH_URL: "http://host:2283", IMMICH_API_TOKEN: "t" }, {});
  assert.equal(config.immichHome, "http://host:2283/api");
  assert.equal(config.immichToken, "t");
});

test("environment variables override the root properties of the config file", () => {
  const config = parseConfig(
    {
      HIMMICH_API_TOKEN: "secret",
      IMMICH_URL: "http://env-host:2283",
      LLM_BASE_URL: "http://llm.env:9999",
      THUMBNAIL_SIZE: "preview",
      DRY_RUN: "true",
      TAGGER_VERSION: "3",
      LLM_TEMPERATURE: "0.25",
      MAX_TAGS: "5",
    },
    {
      immich_url: "http://file-host:2283",
      llm_base_url: "http://llm.file:8080",
      thumbnail_size: "fullsize",
      dry_run: false,
      tagger_version: 1,
      max_tags: 10,
    },
  );
  assert.equal(config.immichHome, "http://env-host:2283/api");
  assert.equal(config.llmBaseUrl, "http://llm.env:9999/v1");
  assert.equal(config.thumbnailSize, "preview");
  assert.equal(config.dryRun, true);
  assert.equal(config.taggerVersion, 3);
  assert.equal(config.llmTemperature, 0.25);
  assert.equal(config.maxTags, 5);
});

test("environment overrides apply when the config file omits the key", () => {
  const config = parseConfig({ ...required, DRY_RUN: "TRUE", MAX_BUCKETS: "4" }, {});
  assert.equal(config.dryRun, true);
  assert.equal(config.maxBuckets, 4);
});

test("rejects malformed environment overrides", () => {
  assert.throws(
    () => parseConfig({ ...required, TAGGER_VERSION: "abc" }, {}),
    (error: unknown) => error instanceof ConfigError && /TAGGER_VERSION must be an integer/.test(error.message),
  );
  assert.throws(
    () => parseConfig({ ...required, DRY_RUN: "yes" }, {}),
    (error: unknown) => error instanceof ConfigError && /DRY_RUN must be true or false/.test(error.message),
  );
  assert.throws(
    () => parseConfig({ ...required, LLM_TEMPERATURE: "hot" }, {}),
    (error: unknown) => error instanceof ConfigError && /LLM_TEMPERATURE must be a number/.test(error.message),
  );
});

test("treats empty environment overrides as unset", () => {
  const config = parseConfig({ ...required, DRY_RUN: "", TAGGER_VERSION: "" }, {});
  assert.equal(config.dryRun, false);
  assert.equal(config.taggerVersion, 1);
});

test("ignores environment variables that are not config overrides", () => {
  const config = parseConfig(
    {
      ...required,
      FRAMES_FILE: "frames.yaml",
      // Structured properties have no environment override.
      FRAMES: "ignored",
      ASSET_TYPES: "VIDEO",
      CHAT_TEMPLATE_KWARGS: "ignored",
      UNKNOWN_VAR: "x",
    },
    {},
  );
  assert.equal(config.llmBaseUrl, "http://127.0.0.1:8080/v1");
  assert.deepEqual(config.frames, []);
  assert.deepEqual(config.assetTypes, ["IMAGE"]);
  assert.equal(config.llmChatTemplateKwargs, undefined);
});

test("applies documented defaults", () => {
  const config = parseConfig(required, {});
  assert.equal(config.immichHome, "http://immich.local:2283/api");
  assert.equal(config.llmBaseUrl, "http://127.0.0.1:8080/v1");
  assert.equal(config.llmModel, undefined);
  assert.equal(config.llmApiKey, undefined);
  assert.equal(config.llmPromptFile, "prompts/tag-image.md");
  assert.equal(config.llmMaxTokens, 300);
  assert.equal(config.llmTimeoutMs, 120_000);
  assert.equal(config.llmTemperature, undefined);
  assert.equal(config.llmConcurrency, 1);
  assert.equal(config.llmChatTemplateKwargs, undefined);
  assert.equal(config.scanOrder, "desc");
  assert.equal(config.stopOnVisitedBucket, true);
  assert.deepEqual(config.assetTypes, ["IMAGE"]);
  assert.equal(config.visibility, "timeline");
  assert.equal(config.thumbnailSize, "thumbnail");
  assert.equal(config.llmReasoningEffort, "none");
  assert.deepEqual(config.frames, []);
  assert.equal(config.runningFile, ".running");
  assert.equal(config.pendingDir, ".pending");
  assert.equal(config.maxAttempts, 3);
  assert.equal(config.dryRun, false);
  assert.equal(config.overwriteDescription, false);
  assert.equal(config.versionKey, "immich-tagger:version");
  assert.equal(config.taggerVersion, 1);
  assert.equal(config.maxTags, 10);
  assert.equal(config.maxDescriptionWords, 20);
  assert.equal(config.maxTagLength, 64);
  assert.equal(config.tagVocabLimit, 200);
  assert.equal(config.httpMaxRetries, 3);
  assert.equal(config.retryBaseMs, 500);
  assert.equal(config.immichTimeoutMs, 30_000);
});

test("normalizes the Immich URL exactly once", () => {
  assert.equal(normalizeImmichHome("http://host:2283"), "http://host:2283/api");
  assert.equal(normalizeImmichHome("http://host:2283/"), "http://host:2283/api");
  assert.equal(normalizeImmichHome("http://host:2283/api"), "http://host:2283/api");
  assert.equal(normalizeImmichHome("http://host:2283/api/"), "http://host:2283/api");
  assert.equal(normalizeImmichHome("http://host/immich"), "http://host/immich/api");
  assert.equal(normalizeImmichHome("http://host/API"), "http://host/API");
});

test("normalizes the LLM URL to /v1 only when it has no path", () => {
  assert.equal(normalizeLlmBaseUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/v1");
  assert.equal(normalizeLlmBaseUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080/v1");
  assert.equal(normalizeLlmBaseUrl("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1");
  assert.equal(normalizeLlmBaseUrl("http://host/openai/v1/"), "http://host/openai/v1");
});

test("rejects invalid URLs", () => {
  assert.throws(
    () => parseConfig({ ...required, IMMICH_URL: "not a url" }, {}),
    (error: unknown) => error instanceof ConfigError && /immich_url is not a valid URL/.test(error.message),
  );
  assert.throws(
    () => parseConfig({ HIMMICH_API_TOKEN: "secret" }, { immich_url: "not a url" }),
    (error: unknown) => error instanceof ConfigError && /immich_url is not a valid URL/.test(error.message),
  );
  assert.throws(
    () => parseConfig(required, { llm_base_url: "not a url" }),
    (error: unknown) => error instanceof ConfigError && /llm_base_url is not a valid URL/.test(error.message),
  );
});

test("reads overrides from the config document", () => {
  const config = parseConfig(required, {
    llm_base_url: "http://llm.local:9999/openai/v1",
    llm_model: "llava",
    llm_api_key: "key",
    llm_prompt_file: "prompts/other.md",
    llm_max_tokens: 512,
    llm_timeout_ms: 60_000,
    llm_temperature: 0.2,
    reasoning_effort: "low",
    chat_template_kwargs: { enable_thinking: false },
    llm_concurrency: 4,
    thumbnail_size: "fullsize",
    tagger_version: 3,
    version_key: "custom:version",
    scan_order: "ASC",
    stop_on_visited_bucket: false,
    max_buckets: 5,
    asset_types: ["image", "video"],
    asset_visibility: "all",
    immich_timeout_ms: 10_000,
    http_max_retries: 1,
    retry_base_ms: 25,
    tag_vocab_limit: 0,
    max_tags: 5,
    max_description_words: 30,
    max_tag_length: 16,
    overwrite_description: true,
    dry_run: true,
    running_file: "/run/immich-tagger/.running",
    pending_dir: "/tmp/queue",
    max_attempts: 7,
    frames: [
      {
        name: "art",
        trigger: "A painting.",
        priority: 10,
        album: "art",
        tags: ["art"],
        threshold: 0.6,
      },
    ],
  });
  assert.equal(config.llmBaseUrl, "http://llm.local:9999/openai/v1");
  assert.equal(config.llmModel, "llava");
  assert.equal(config.llmApiKey, "key");
  assert.equal(config.llmPromptFile, "prompts/other.md");
  assert.equal(config.llmMaxTokens, 512);
  assert.equal(config.llmTimeoutMs, 60_000);
  assert.equal(config.llmTemperature, 0.2);
  assert.equal(config.llmReasoningEffort, "low");
  assert.deepEqual(config.llmChatTemplateKwargs, { enable_thinking: false });
  assert.equal(config.llmConcurrency, 4);
  assert.equal(config.thumbnailSize, "fullsize");
  assert.equal(config.taggerVersion, 3);
  assert.equal(config.versionKey, "custom:version");
  assert.equal(config.scanOrder, "asc");
  assert.equal(config.stopOnVisitedBucket, false);
  assert.equal(config.maxBuckets, 5);
  assert.deepEqual(config.assetTypes, ["IMAGE", "VIDEO"]);
  assert.equal(config.visibility, undefined);
  assert.equal(config.immichTimeoutMs, 10_000);
  assert.equal(config.httpMaxRetries, 1);
  assert.equal(config.retryBaseMs, 25);
  assert.equal(config.tagVocabLimit, 0);
  assert.equal(config.maxTags, 5);
  assert.equal(config.maxDescriptionWords, 30);
  assert.equal(config.maxTagLength, 16);
  assert.equal(config.overwriteDescription, true);
  assert.equal(config.dryRun, true);
  assert.equal(config.runningFile, "/run/immich-tagger/.running");
  assert.equal(config.pendingDir, "/tmp/queue");
  assert.equal(config.maxAttempts, 7);
  assert.equal(config.frames.length, 1);
  assert.equal(config.frames[0]?.name, "art");
  assert.equal(config.frames[0]?.threshold, 0.6);
});

test("normalizes enum values case-insensitively and trims strings", () => {
  assert.equal(parseConfig(required, { thumbnail_size: "Preview" }).thumbnailSize, "preview");
  assert.equal(parseConfig(required, { thumbnail_size: "  FULLSIZE " }).thumbnailSize, "fullsize");
  assert.equal(parseConfig(required, { asset_visibility: "TIMELINE" }).visibility, "timeline");
  assert.equal(parseConfig(required, { asset_visibility: " Archive " }).visibility, "archive");
  assert.equal(parseConfig(required, { asset_visibility: "All" }).visibility, undefined);
  // null means unset, like an omitted key.
  assert.equal(parseConfig(required, { asset_visibility: null }).visibility, "timeline");
  assert.equal(parseConfig(required, { thumbnail_size: null }).thumbnailSize, "thumbnail");
});

test("rejects unknown top-level keys", () => {
  assert.throws(
    () => parseConfig(required, { frames_file: "frames.yaml" }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /unknown key "frames_file"/);
      assert.match(error.message, /allowed: /);
      return true;
    },
  );
});

test("rejects invalid types and values", () => {
  // Numbers where numbers are expected, strings where strings are expected.
  assert.throws(() => parseConfig(required, { thumbnail_size: 5 }), ConfigError);
  assert.throws(() => parseConfig(required, { dry_run: "yes" }), ConfigError);
  assert.throws(() => parseConfig(required, { stop_on_visited_bucket: "no" }), ConfigError);
  assert.throws(() => parseConfig(required, { llm_temperature: "hot" }), ConfigError);
  assert.throws(() => parseConfig(required, { chat_template_kwargs: [1, 2] }), ConfigError);
  assert.throws(() => parseConfig(required, { asset_types: "IMAGE,VIDEO" }), ConfigError);
  assert.throws(() => parseConfig(required, { asset_types: [1] }), ConfigError);
  // Enums and ranges.
  assert.throws(() => parseConfig(required, { thumbnail_size: "huge" }), ConfigError);
  assert.throws(() => parseConfig(required, { scan_order: "sideways" }), ConfigError);
  assert.throws(() => parseConfig(required, { asset_visibility: "NOWHERE" }), ConfigError);
  assert.throws(() => parseConfig(required, { asset_types: ["IMAGE", "HOLOGRAM"] }), ConfigError);
  assert.throws(() => parseConfig(required, { max_buckets: 0 }), ConfigError);
  assert.throws(() => parseConfig(required, { max_tags: 0 }), ConfigError);
  assert.throws(() => parseConfig(required, { max_attempts: 0 }), ConfigError);
  assert.throws(() => parseConfig(required, { tagger_version: 0 }), ConfigError);
  assert.throws(() => parseConfig(required, { tagger_version: "v2" }), ConfigError);
  assert.throws(() => parseConfig(required, { llm_timeout_ms: "abc" }), ConfigError);
  assert.throws(() => parseConfig(required, { http_max_retries: -1 }), ConfigError);
  // Frames validation surfaces as a config issue.
  assert.throws(
    () => parseConfig(required, { frames: [{ trigger: "no name" }] }),
    (error: unknown) => error instanceof ConfigError && /frames: /.test(error.message),
  );
  assert.throws(() => parseConfig(required, { frames: "not a list" }), ConfigError);
});

test("rejects a non-mapping document", () => {
  assert.throws(() => parseConfig(required, "just a string"), ConfigError);
  assert.throws(() => parseConfig(required, [1, 2]), ConfigError);
  // An empty file (null document) is legal: every setting takes its default.
  assert.equal(parseConfig(required, null).thumbnailSize, "thumbnail");
});

test("loadConfig fails when the file does not exist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-config-"));
  try {
    await assert.rejects(
      () => loadConfig(required, join(dir, "missing.yaml")),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /config file not found/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig fails on invalid YAML", async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-config-"));
  try {
    const path = join(dir, CONFIG_FILE);
    await writeFile(path, "llm_base_url: [unclosed\n");
    await assert.rejects(
      () => loadConfig(required, path),
      (error: unknown) => error instanceof ConfigError && /invalid YAML/.test(error.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig reads frames and settings from the file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-config-"));
  try {
    const path = join(dir, CONFIG_FILE);
    await writeFile(
      path,
      [
        "thumbnail_size: preview",
        "reasoning_effort: low",
        "tagger_version: 4",
        "frames:",
        "  - name: art",
        '    trigger: "A painting or drawing."',
        "    album: art",
        "    tags: [art]",
        "",
      ].join("\n"),
    );
    const config = await loadConfig(required, path);
    assert.equal(config.thumbnailSize, "preview");
    assert.equal(config.llmReasoningEffort, "low");
    assert.equal(config.taggerVersion, 4);
    assert.equal(config.frames.length, 1);
    assert.equal(config.frames[0]?.name, "art");
    // Defaults still apply for keys the file omits.
    assert.equal(config.llmBaseUrl, "http://127.0.0.1:8080/v1");
    assert.equal(config.dryRun, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig reads an empty file as all defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "immich-tagger-config-"));
  try {
    const path = join(dir, CONFIG_FILE);
    await writeFile(path, "# nothing but a comment\n");
    const config = await loadConfig(required, path);
    assert.equal(config.thumbnailSize, "thumbnail");
    assert.deepEqual(config.frames, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});