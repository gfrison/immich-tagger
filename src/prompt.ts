import { readFile } from "node:fs/promises";
import { framePromptBlock, type Frame } from "./frames.js";

export interface PromptContext {
  existingTags?: string[];
  vocabLimit: number;
  location?: string | undefined;
  frames?: Frame[];
}

export const FRAMES_PLACEHOLDER = "{{FRAMES_BLOCK}}";

function sanitizeInline(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function buildPrompt(base: string, context: PromptContext): string {
  const frames = context.frames ?? [];
  const block = framePromptBlock(frames);

  let prompt = base;
  if (prompt.includes(FRAMES_PLACEHOLDER)) {
    prompt = prompt.split(FRAMES_PLACEHOLDER).join(block);
    if (block === "") {
      prompt = prompt.replace(/\n{3,}/g, "\n\n");
    }
  } else if (block !== "") {
    prompt = `${prompt.trimEnd()}\n\n${block}\n`;
  }

  const parts: string[] = [prompt.trim()];

  const tags = (context.existingTags ?? [])
    .map(sanitizeInline)
    .filter(Boolean)
    .slice(0, context.vocabLimit);
  if (tags.length > 0) {
    parts.push(
      `Existing tags in this Immich library (reuse these exact names when they fit):\n${tags.join(", ")}`,
    );
  }

  const location = context.location ? sanitizeInline(context.location) : "";
  if (location) {
    parts.push(
      `Location context (from photo GPS metadata): ${location}.\n` +
        "Use it only to interpret the scene. Do not invent landmarks, people, events or dates from it.",
    );
  }

  return `${parts.join("\n\n")}\n`;
}

export async function loadPrompt(path: string): Promise<string> {
  const prompt = await readFile(path, "utf8");
  if (prompt.trim() === "") {
    throw new Error(`prompt file is empty: ${path}`);
  }
  return prompt;
}
