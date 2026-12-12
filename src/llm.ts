import type { HttpClient } from "./http.js";
import type { Logger } from "./logger.js";

/**
 * Runs async tasks with a fixed concurrency limit. The default limit of 1 keeps
 * a single LLM request in flight, even if callers fire several.
 */
export class TaskQueue {
  private readonly limit: number;
  private active = 0;
  private peak = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(limit = 1) {
    this.limit = Math.max(1, Math.floor(limit));
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    const start = async (): Promise<T> => {
      this.peak = Math.max(this.peak, this.active);
      try {
        return await task();
      } finally {
        // Hand the slot straight to the next waiter so a newcomer cannot jump in.
        const next = this.waiting.shift();
        if (next) {
          next();
        } else {
          this.active -= 1;
        }
      }
    };
    if (this.active >= this.limit) {
      return new Promise<T>((resolve, reject) => {
        this.waiting.push(() => {
          start().then(resolve, reject);
        });
      });
    }
    this.active += 1;
    return start();
  }

  get maxConcurrency(): number {
    return this.peak;
  }
}

/** Strictly one task at a time. */
export class SerialQueue extends TaskQueue {
  constructor() {
    super(1);
  }
}

export interface LlmImageRequest {
  image: Buffer;
  mimeType: string;
  prompt: string;
  model: string;
  maxTokens: number;
  temperature?: number | undefined;
  reasoningEffort?: string | undefined;
  chatTemplateKwargs?: Record<string, unknown> | undefined;
  /** Receives the token counts the server reports, when it reports them. */
  onUsage?: (usage: LlmUsage) => void;
}

export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
}

export interface LlmClient {
  chatWithImage(request: LlmImageRequest): Promise<string>;
}

interface ChatContentPart {
  type?: string;
  text?: string;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | Array<ChatContentPart | string> | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface ModelsResponse {
  data?: Array<{ id?: string }>;
}

export function imageDataUrl(image: Buffer, mimeType: string): string {
  return `data:${mimeType};base64,${image.toString("base64")}`;
}

export function extractMessageContent(response: ChatCompletionResponse): string {
  const content = response.choices?.[0]?.message?.content;
  if (typeof content === "string" && content.trim() !== "") {
    return content;
  }
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (typeof part === "string" ? part : (part?.text ?? "")))
      .join("")
      .trim();
    if (text !== "") {
      return text;
    }
  }
  throw new Error("LLM response did not contain any message content");
}

export function createLlmClient(options: {
  http: HttpClient;
  queue?: TaskQueue;
}): LlmClient {
  const queue = options.queue ?? new SerialQueue();
  return {
    chatWithImage(request) {
      return queue.run(async () => {
        const body = {
          model: request.model,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: request.prompt },
                {
                  type: "image_url",
                  image_url: { url: imageDataUrl(request.image, request.mimeType) },
                },
              ],
            },
          ],
          max_tokens: request.maxTokens,
          stream: false,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.reasoningEffort === undefined ? {} : { reasoning_effort: request.reasoningEffort }),
          ...(request.chatTemplateKwargs === undefined
            ? {}
            : { chat_template_kwargs: request.chatTemplateKwargs }),
        };
        const response = await options.http.json<ChatCompletionResponse>("/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        request.onUsage?.({
          promptTokens: response.usage?.prompt_tokens,
          completionTokens: response.usage?.completion_tokens,
        });
        return extractMessageContent(response);
      });
    },
  };
}

export async function resolveModel(
  http: HttpClient,
  configured: string | undefined,
  logger?: Pick<Logger, "warn">,
): Promise<string> {
  let available: string[] = [];
  try {
    const response = await http.json<ModelsResponse>("/models");
    available = (response?.data ?? []).map((model) => model.id).filter((id): id is string => Boolean(id));
  } catch (error) {
    if (configured) {
      logger?.warn(`could not list LLM models (${(error as Error).message}); using configured model "${configured}"`);
      return configured;
    }
    throw new Error(`could not list LLM models and LLM_MODEL is not set: ${(error as Error).message}`);
  }

  if (configured) {
    if (available.length > 0 && !available.includes(configured)) {
      logger?.warn(`configured LLM_MODEL "${configured}" is not in /v1/models (${available.join(", ")})`);
    }
    return configured;
  }

  const first = available[0];
  if (!first) {
    throw new Error("LLM server returned no models; set LLM_MODEL");
  }
  return first;
}
