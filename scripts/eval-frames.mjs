#!/usr/bin/env node
// Scores a folder of real photos against a frames YAML file with the local
// vision model. Run it after `npm run build`:
//
//   node scripts/eval-frames.mjs --frames frames.example.yaml --dir ~/Pictures --limit 20
//
// It only reads images and calls the LLM; nothing is written to Immich.
import { readFile, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { normalizeLlmBaseUrl } from "../dist/src/config.js";
import { loadFrames, resolveFrameActions } from "../dist/src/frames.js";
import { parseLlmResponse } from "../dist/src/parser.js";
import { buildPrompt, loadPrompt } from "../dist/src/prompt.js";

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"]);
const MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

/** Immich may return WebP thumbnails even when the file is saved as .jpg. */
function mimeFor(data, extension) {
  if (data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP") {
    return "image/webp";
  }
  if (data[0] === 0xff && data[1] === 0xd8) {
    return "image/jpeg";
  }
  if (data.subarray(1, 4).toString() === "PNG") {
    return "image/png";
  }
  return MIME[extension];
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    frames: { type: "string" },
    images: { type: "string", multiple: true },
    dir: { type: "string" },
    limit: { type: "string" },
    "base-url": { type: "string" },
    model: { type: "string" },
    prompt: { type: "string" },
    "max-tokens": { type: "string" },
  },
});

if (!values.frames) {
  console.error("usage: eval-frames.mjs --frames <frames.yaml> (--images a.jpg b.png | --dir <folder>) [options]");
  process.exit(2);
}

const baseUrl = normalizeLlmBaseUrl(values["base-url"] ?? process.env.LLM_BASE_URL ?? "http://127.0.0.1:8080");
const maxTokens = Number(values["max-tokens"] ?? 400);
const limit = values.limit === undefined ? undefined : Number(values.limit);

async function resolveModel() {
  if (values.model || process.env.LLM_MODEL) {
    return values.model ?? process.env.LLM_MODEL;
  }
  const response = await fetch(`${baseUrl}/models`);
  const body = await response.json();
  const first = body?.data?.[0]?.id;
  if (!first) {
    throw new Error("the LLM server listed no models; pass --model");
  }
  return first;
}

async function collectImages() {
  const paths = [...(values.images ?? []), ...positionals];
  if (values.dir) {
    for (const entry of await readdir(values.dir, { withFileTypes: true })) {
      if (entry.isFile() && IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        paths.push(join(values.dir, entry.name));
      }
    }
  }
  const unique = [...new Set(paths)].sort();
  return limit === undefined ? unique : unique.slice(0, limit);
}

const { frames } = await loadFrames(values.frames);
const basePrompt = await loadPrompt(values.prompt ?? "prompts/tag-image.md");
const model = await resolveModel();
const images = await collectImages();
if (images.length === 0) {
  console.error("no images found");
  process.exit(1);
}

console.log(`model=${model} frames=${frames.map((frame) => frame.name).join(",")} images=${images.length}`);
const matches = new Map(frames.map((frame) => [frame.name, 0]));

for (const path of images) {
  const extension = extname(path).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) {
    console.log(`SKIP ${path}: unsupported extension`);
    continue;
  }
  const data = await readFile(path);
  const mime = mimeFor(data, extension);
  if (!mime) {
    console.log(`SKIP ${path}: unknown image format`);
    continue;
  }
  const prompt = buildPrompt(basePrompt, { vocabLimit: 0, frames });
  const started = Date.now();
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: `data:${mime};base64,${data.toString("base64")}` } },
          ],
        },
      ],
      max_tokens: maxTokens,
      temperature: 0,
      reasoning_effort: "none",
      stream: false,
    }),
  });
  const body = await response.json();
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    console.log(`FAIL ${path}: ${JSON.stringify(body).slice(0, 300)}`);
    continue;
  }

  let result;
  try {
    result = parseLlmResponse(content, {
      maxTags: 20,
      maxDescriptionWords: 40,
      maxTagLength: 64,
      frames,
    });
  } catch (error) {
    console.log(`FAIL ${path}: ${error.message}\n  raw: ${content.replace(/\s+/g, " ").slice(0, 300)}`);
    continue;
  }

  const actions = resolveFrameActions(frames, result.frames);
  for (const match of actions.matched) {
    matches.set(match.frame.name, (matches.get(match.frame.name) ?? 0) + 1);
  }
  const scores = frames.map((frame) => `${frame.name}=${(result.frames[frame.name] ?? 0).toFixed(2)}`).join(" ");
  const actionsText = actions.matched.length
    ? ` matched=[${actions.matched.map((match) => match.frame.name).join(", ")}] album=${actions.album ?? "-"} archive=${actions.archive ?? "-"} delete=${actions.delete ?? "-"}`
    : " matched=[]";
  console.log(`\n${path} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  console.log(`  ${scores}${actionsText}`);
  console.log(`  tags=[${result.tags.join(", ")}]`);
  console.log(`  description="${result.description}"`);
}

console.log("\nframe match counts:");
for (const frame of frames) {
  console.log(`  ${frame.name}: ${matches.get(frame.name) ?? 0}/${images.length}`);
}
