import assert from "node:assert/strict";
import { test } from "node:test";
import type { HttpClient } from "../src/http.js";
import type { LlmUsage } from "../src/llm.js";
import {
  SerialQueue,
  TaskQueue,
  createLlmClient,
  extractMessageContent,
  imageDataUrl,
  resolveModel,
} from "../src/llm.js";
import { delay, silentLogger } from "./helpers.js";

test("SerialQueue never runs two tasks at once", async () => {
  const queue = new SerialQueue();
  let active = 0;
  let peak = 0;
  const task = async (id: number) => {
    active += 1;
    peak = Math.max(peak, active);
    await delay(10);
    active -= 1;
    return id;
  };
  const results = await Promise.all([queue.run(() => task(1)), queue.run(() => task(2)), queue.run(() => task(3))]);
  assert.deepEqual(results, [1, 2, 3]);
  assert.equal(peak, 1);
  assert.equal(queue.maxConcurrency, 1);
});

test("SerialQueue continues after a failure", async () => {
  const queue = new SerialQueue();
  await assert.rejects(() => queue.run(async () => Promise.reject(new Error("boom"))));
  assert.equal(await queue.run(async () => "next"), "next");
});

test("TaskQueue runs up to its limit and never more", async () => {
  const queue = new TaskQueue(2);
  let active = 0;
  let peak = 0;
  const task = async (id: number) => {
    active += 1;
    peak = Math.max(peak, active);
    await delay(10);
    active -= 1;
    return id;
  };
  const results = await Promise.all([1, 2, 3, 4, 5].map((id) => queue.run(() => task(id))));
  assert.deepEqual(results, [1, 2, 3, 4, 5]);
  assert.equal(peak, 2);
  assert.equal(queue.maxConcurrency, 2);
});

test("imageDataUrl encodes mime type and base64", () => {
  assert.equal(imageDataUrl(Buffer.from("hi"), "image/jpeg"), "data:image/jpeg;base64,aGk=");
});

test("extractMessageContent handles strings, parts and errors", () => {
  assert.equal(extractMessageContent({ choices: [{ message: { content: "hello" } }] }), "hello");
  assert.equal(
    extractMessageContent({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] }),
    "ab",
  );
  assert.throws(() => extractMessageContent({}), /did not contain/);
  assert.throws(() => extractMessageContent({ choices: [{ message: { content: "" } }] }), /did not contain/);
});

test("extractMessageContent joins raw string parts in a content array", () => {
  assert.equal(
    extractMessageContent({ choices: [{ message: { content: ["a", { text: "b" }, "c"] } }] }),
    "abc",
  );
});

test("chatWithImage sends an OpenAI-compatible vision request", async () => {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const http: HttpClient = {
    baseUrl: "http://llm/v1",
    async json<T>(path: string, init?: RequestInit): Promise<T> {
      calls.push({ path, init });
      return { choices: [{ message: { content: "a dog" } }] } as T;
    },
    async binary() {
      throw new Error("unused");
    },
  };
  const client = createLlmClient({ http });
  const answer = await client.chatWithImage({
    image: Buffer.from("img"),
    mimeType: "image/png",
    prompt: "describe",
    model: "vision-model",
    maxTokens: 123,
    temperature: 0.5,
  });
  assert.equal(answer, "a dog");
  assert.equal(calls[0]?.path, "/chat/completions");
  assert.equal(calls[0]?.init?.method, "POST");
  const body = JSON.parse(String(calls[0]?.init?.body));
  assert.equal(body.model, "vision-model");
  assert.equal(body.max_tokens, 123);
  assert.equal(body.temperature, 0.5);
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages[0].content[0], { type: "text", text: "describe" });
  assert.deepEqual(body.messages[0].content[1], {
    type: "image_url",
    image_url: { url: "data:image/png;base64,aW1n" },
  });
});

test("chatWithImage forwards the reasoning controls when configured", async () => {
  let body: Record<string, unknown> = {};
  const http: HttpClient = {
    baseUrl: "http://llm/v1",
    async json<T>(_path: string, init?: RequestInit): Promise<T> {
      body = JSON.parse(String(init?.body));
      return { choices: [{ message: { content: "ok" } }] } as T;
    },
    async binary() {
      throw new Error("unused");
    },
  };
  await createLlmClient({ http }).chatWithImage({
    image: Buffer.from("x"),
    mimeType: "image/jpeg",
    prompt: "p",
    model: "m",
    maxTokens: 10,
    reasoningEffort: "none",
    chatTemplateKwargs: { enable_thinking: false },
  });
  assert.equal(body.reasoning_effort, "none");
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
});

test("chatWithImage reports the token usage to the caller", async () => {
  let usage: LlmUsage | undefined;
  const http: HttpClient = {
    baseUrl: "http://llm/v1",
    async json<T>(): Promise<T> {
      return {
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 900, completion_tokens: 42 },
      } as T;
    },
    async binary() {
      throw new Error("unused");
    },
  };
  await createLlmClient({ http }).chatWithImage({
    image: Buffer.from("x"),
    mimeType: "image/jpeg",
    prompt: "p",
    model: "m",
    maxTokens: 10,
    onUsage: (reported) => {
      usage = reported;
    },
  });
  assert.deepEqual(usage, { promptTokens: 900, completionTokens: 42 });
});

test("chatWithImage omits temperature when not set", async () => {
  let body: Record<string, unknown> = {};
  const http: HttpClient = {
    baseUrl: "http://llm/v1",
    async json<T>(_path: string, init?: RequestInit): Promise<T> {
      body = JSON.parse(String(init?.body));
      return { choices: [{ message: { content: "ok" } }] } as T;
    },
    async binary() {
      throw new Error("unused");
    },
  };
  await createLlmClient({ http }).chatWithImage({
    image: Buffer.from("x"),
    mimeType: "image/jpeg",
    prompt: "p",
    model: "m",
    maxTokens: 10,
  });
  assert.equal("temperature" in body, false);
});

function modelsHttp(models: string[] | Error): HttpClient {
  return {
    baseUrl: "http://llm/v1",
    async json<T>(): Promise<T> {
      if (models instanceof Error) {
        throw models;
      }
      return { data: models.map((id) => ({ id })) } as T;
    },
    async binary() {
      throw new Error("unused");
    },
  };
}

test("resolveModel uses the configured model", async () => {
  assert.equal(await resolveModel(modelsHttp(["a", "b"]), "b"), "b");
});

test("resolveModel picks the first available model", async () => {
  assert.equal(await resolveModel(modelsHttp(["first", "second"]), undefined), "first");
});

test("resolveModel warns when the configured model is not listed", async () => {
  const warnings: string[] = [];
  const model = await resolveModel(modelsHttp(["a"]), "missing", {
    warn: (message) => warnings.push(message),
  });
  assert.equal(model, "missing");
  assert.match(warnings[0] ?? "", /not in \/v1\/models/);
});

test("resolveModel falls back to the configured model when listing fails", async () => {
  const warnings: string[] = [];
  const model = await resolveModel(modelsHttp(new Error("down")), "configured", {
    warn: (message) => warnings.push(message),
  });
  assert.equal(model, "configured");
  assert.match(warnings[0] ?? "", /could not list LLM models/);
});

test("resolveModel throws when listing fails and nothing is configured", async () => {
  await assert.rejects(() => resolveModel(modelsHttp(new Error("down")), undefined), /LLM_MODEL is not set/);
});

test("resolveModel throws when the server has no models", async () => {
  await assert.rejects(() => resolveModel(modelsHttp([]), undefined), /returned no models/);
});
