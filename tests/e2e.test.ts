import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "../src/config.js";
import { createHttpClient } from "../src/http.js";
import { createImmichClient } from "../src/immich.js";
import { createLlmClient, resolveModel } from "../src/llm.js";
import { LocationResolver } from "../src/location.js";
import { collectingLogger } from "../src/logger.js";
import { run } from "../src/runner.js";
import { sendJson, sendText, startServer } from "./helpers.js";
import { TagResolver } from "../src/tags.js";

test("end-to-end run against fake Immich and LLM servers", async () => {
  const metadata = new Map<string, unknown>([["asset-2", { version: 1 }]]);
  const tags = new Map<string, { id: string; name: string; value: string }>([
    ["dog", { id: "tag-dog", name: "dog", value: "dog" }],
  ]);
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  const llmRequests: unknown[] = [];
  const attached: Array<{ assetIds: string[]; tagIds: string[] }> = [];

  const immich = await startServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname.replace(/^\/api/, "");
    const body = request.body ? JSON.parse(request.body) : undefined;

    if (request.method === "GET" && path === "/timeline/buckets") {
      sendJson(response, 200, [{ timeBucket: "2026-02-01", count: 3 }]);
      return;
    }
    if (request.method === "GET" && path === "/timeline/bucket") {
      sendJson(response, 200, {
        id: ["asset-1", "asset-2", "video-1"],
        isImage: [true, true, false],
        fileCreatedAt: ["2026-02-01T10:00:00Z", "2026-02-01T09:00:00Z", "2026-02-01T08:00:00Z"],
        isTrashed: [false, false, false],
      });
      return;
    }
    if (request.method === "GET" && path.startsWith("/assets/") && path.includes("/metadata/")) {
      const id = path.split("/")[2] ?? "";
      if (metadata.has(id)) {
        sendJson(response, 200, { key: "immich-tagger:version", value: metadata.get(id) });
      } else {
        sendJson(response, 400, {
          message: `Metadata with key "immich-tagger:version" not found for asset with id "${id}"`,
        });
      }
      return;
    }
    if (request.method === "GET" && path === "/assets/asset-1/thumbnail") {
      sendText(response, 200, "fake-jpeg-bytes", "image/jpeg");
      return;
    }
    if (request.method === "GET" && path === "/assets/asset-2/thumbnail") {
      sendText(response, 200, "fake-jpeg-bytes", "image/jpeg");
      return;
    }
    if (request.method === "GET" && path === "/assets/asset-1") {
      sendJson(response, 200, {
        id: "asset-1",
        type: "IMAGE",
        fileCreatedAt: "2026-02-01T10:00:00Z",
        originalFileName: "dog.jpg",
        description: "",
        exifInfo: { latitude: 45.46, longitude: 9.19, city: "Milan", country: "Italy" },
      });
      return;
    }
    if (request.method === "GET" && path === "/assets/asset-2") {
      sendJson(response, 200, {
        id: "asset-2",
        type: "IMAGE",
        fileCreatedAt: "2026-02-01T09:00:00Z",
        originalFileName: "cat.jpg",
        description: "A cat.",
      });
      return;
    }
    if (request.method === "GET" && path === "/tags") {
      sendJson(response, 200, [...tags.values()]);
      return;
    }
    if (request.method === "POST" && path === "/tags") {
      const name = String(body.name);
      const existing = tags.get(name.toLowerCase());
      if (existing) {
        sendJson(response, 400, { message: "Tag already exists" });
        return;
      }
      const tag = { id: `tag-${name}`, name, value: name };
      tags.set(name.toLowerCase(), tag);
      writes.push({ method: request.method, path, body });
      sendJson(response, 200, tag);
      return;
    }
    if (request.method === "PUT" && path === "/tags/assets") {
      writes.push({ method: request.method, path, body });
      attached.push({ assetIds: body.assetIds, tagIds: body.tagIds });
      sendJson(response, 200, { count: body.tagIds.length });
      return;
    }
    if (request.method === "PATCH" && path === "/assets/asset-1") {
      writes.push({ method: request.method, path, body });
      sendJson(response, 200, {});
      return;
    }
    if (request.method === "PUT" && path.endsWith("/metadata") && path.startsWith("/assets/")) {
      const id = path.split("/")[2] ?? "";
      writes.push({ method: request.method, path, body });
      for (const item of body.items) {
        metadata.set(id, item.value);
      }
      sendJson(response, 200, []);
      return;
    }
    sendJson(response, 404, { message: `unhandled ${request.method} ${path}` });
  });

  const llm = await startServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      sendJson(response, 200, { data: [{ id: "test-vision" }] });
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      llmRequests.push(JSON.parse(request.body));
      sendJson(response, 200, {
        choices: [{ message: { role: "assistant", content: '{"description":"A dog in a park.","tags":["dog","park"]}' } }],
      });
      return;
    }
    sendJson(response, 404, { message: "unhandled" });
  });

  const pendingDir = await mkdtemp(join(tmpdir(), "immich-tagger-e2e-"));
  try {
    const config = parseConfig(
      {
        HIMMICH_HOME: immich.url,
        HIMMICH_API_TOKEN: "e2e-secret",
      },
      {
        llm_base_url: llm.url,
        pending_dir: pendingDir,
      },
    );
    const { logger, lines } = collectingLogger();

    const runOnce = async (taggerVersion?: number) => {
      const immichHttp = createHttpClient({
        baseUrl: config.immichHome,
        headers: { "x-api-key": config.immichToken },
        timeoutMs: 5000,
        maxRetries: 0,
        retryBaseMs: 10,
        logger,
      });
      const llmHttp = createHttpClient({
        baseUrl: config.llmBaseUrl,
        timeoutMs: 5000,
        maxRetries: 0,
        retryBaseMs: 10,
        logger,
      });
      const immichClient = createImmichClient(immichHttp);
      const llmClient = createLlmClient({ http: llmHttp });
      const model = await resolveModel(llmHttp, config.llmModel, logger);
      return run({
        config,
        immich: immichClient,
        llm: llmClient,
        tags: new TagResolver(immichClient, logger),
        locations: new LocationResolver(immichClient, logger),
        basePrompt: "Base prompt.",
        model,
        logger,
        taggerVersion,
      });
    };

    const first = await runOnce();
    assert.deepEqual(
      { processed: first.processed, skipped: first.versionSkipped, assets: first.assetsScanned, stop: first.stopReason },
      // Two assets pass the type filter in one bucket; each is counted once even
      // though the second fetch pass looks at them again.
      { processed: 1, skipped: 2, assets: 2, stop: "fully-visited" },
    );
    assert.equal(llmRequests.length, 1);

    const llmBody = llmRequests[0] as {
      model: string;
      messages: Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
      max_tokens: number;
      stream: boolean;
    };
    assert.equal(llmBody.model, "test-vision");
    assert.equal(llmBody.stream, false);
    assert.equal(typeof llmBody.max_tokens, "number");
    assert.equal(llmBody.messages[0]?.content[0]?.type, "text");
    assert.match(llmBody.messages[0]?.content[0]?.text ?? "", /Base prompt\./);
    assert.match(llmBody.messages[0]?.content[0]?.text ?? "", /Milan, Italy/);
    assert.equal(llmBody.messages[0]?.content[1]?.type, "image_url");
    assert.match(llmBody.messages[0]?.content[1]?.image_url?.url ?? "", /^data:image\/jpeg;base64,/);

    const descriptionWrite = writes.find((write) => write.path === "/assets/asset-1");
    assert.deepEqual(descriptionWrite?.body, { description: "A dog in a park." });
    assert.deepEqual(attached, [{ assetIds: ["asset-1"], tagIds: ["tag-dog", "tag-park"] }]);
    assert.ok(writes.some((write) => write.path === "/assets/asset-1/metadata"));

    assert.equal(lines.some((line) => line.includes("WROTE description")), true);
    assert.equal(lines.some((line) => line.includes("e2e-secret")), false);

    const second = await runOnce();
    assert.equal(second.stopReason, "fully-visited");
    assert.equal(second.versionSkipped, 2);
    assert.equal(llmRequests.length, 1);

    // Raising the version reprocesses everything below it.
    const third = await runOnce(2);
    assert.equal(third.processed, 2);
    assert.equal(third.versionSkipped, 2);
    assert.equal(llmRequests.length, 3);

    const fourth = await runOnce(2);
    assert.equal(fourth.stopReason, "fully-visited");
    assert.equal(fourth.versionSkipped, 2);
    assert.equal(llmRequests.length, 3);
  } finally {
    await immich.close();
    await llm.close();
    await rm(pendingDir, { recursive: true, force: true });
  }
});

test("end-to-end frame actions reach Immich in order", async () => {
  const metadata = new Map<string, unknown>();
  const tags = new Map<string, { id: string; name: string; value: string }>();
  const albums = new Map<string, { id: string; albumName: string }>();
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  const llmRequests: unknown[] = [];

  const immich = await startServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname.replace(/^\/api/, "");
    const body = request.body ? JSON.parse(request.body) : undefined;

    if (request.method === "GET" && path === "/timeline/buckets") {
      sendJson(response, 200, [{ timeBucket: "2026-02-01", count: 1 }]);
      return;
    }
    if (request.method === "GET" && path === "/timeline/bucket") {
      sendJson(response, 200, {
        id: ["asset-1"],
        isImage: [true],
        fileCreatedAt: ["2026-02-01T10:00:00Z"],
        isTrashed: [false],
      });
      return;
    }
    if (request.method === "GET" && path.startsWith("/assets/") && path.includes("/metadata/")) {
      if (metadata.has("asset-1")) {
        sendJson(response, 200, { key: "immich-tagger:version", value: metadata.get("asset-1") });
      } else {
        sendJson(response, 400, { message: "Metadata not found" });
      }
      return;
    }
    if (request.method === "GET" && path === "/assets/asset-1/thumbnail") {
      sendText(response, 200, "fake-jpeg-bytes", "image/jpeg");
      return;
    }
    if (request.method === "GET" && path === "/assets/asset-1") {
      sendJson(response, 200, {
        id: "asset-1",
        type: "IMAGE",
        fileCreatedAt: "2026-02-01T10:00:00Z",
        originalFileName: "painting.jpg",
        description: "",
      });
      return;
    }
    if (request.method === "GET" && path === "/tags") {
      sendJson(response, 200, [...tags.values()]);
      return;
    }
    if (request.method === "POST" && path === "/tags") {
      const name = String(body.name);
      const tag = { id: `tag-${name}`, name, value: name };
      tags.set(name.toLowerCase(), tag);
      writes.push({ method: request.method, path, body });
      sendJson(response, 200, tag);
      return;
    }
    if (request.method === "PUT" && path === "/tags/assets") {
      writes.push({ method: request.method, path, body });
      sendJson(response, 200, []);
      return;
    }
    if (request.method === "GET" && path === "/albums") {
      sendJson(response, 200, [...albums.values()]);
      return;
    }
    if (request.method === "POST" && path === "/albums") {
      const album = { id: "album-art", albumName: String(body.albumName) };
      albums.set(album.albumName, album);
      writes.push({ method: request.method, path, body });
      sendJson(response, 200, album);
      return;
    }
    if (request.method === "PUT" && path === "/albums/album-art/assets") {
      writes.push({ method: request.method, path, body });
      sendJson(response, 200, [{ id: "asset-1", success: true }]);
      return;
    }
    if (request.method === "PUT" && path === "/assets") {
      writes.push({ method: request.method, path, body });
      sendJson(response, 200, []);
      return;
    }
    if (request.method === "PATCH" && path === "/assets/asset-1") {
      writes.push({ method: request.method, path, body });
      sendJson(response, 200, {});
      return;
    }
    if (request.method === "PUT" && path.endsWith("/metadata") && path.startsWith("/assets/")) {
      const id = path.split("/")[2] ?? "";
      writes.push({ method: request.method, path, body });
      for (const item of body.items) {
        metadata.set(id, item.value);
      }
      sendJson(response, 200, []);
      return;
    }
    sendJson(response, 404, { message: `unhandled ${request.method} ${path}` });
  });

  const llm = await startServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      sendJson(response, 200, { data: [{ id: "test-vision" }] });
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      llmRequests.push(JSON.parse(request.body));
      sendJson(response, 200, {
        choices: [
          {
            message: {
              role: "assistant",
              content: '{"description":"A painting.","tags":["dog"],"frames":{"art":0.9}}',
            },
          },
        ],
      });
      return;
    }
    sendJson(response, 404, { message: "unhandled" });
  });

  const pendingDir = await mkdtemp(join(tmpdir(), "immich-tagger-e2e-frames-"));
  try {
    const config = parseConfig(
      {
        HIMMICH_HOME: immich.url,
        HIMMICH_API_TOKEN: "e2e-secret",
      },
      {
        llm_base_url: llm.url,
        pending_dir: pendingDir,
        tagger_version: 2,
        frames: [
          {
            name: "art",
            priority: 10,
            trigger: "A painting or drawing.",
            album: "art",
            archive: true,
            tags: ["art"],
            threshold: 0.7,
          },
        ],
      },
    );
    const { logger } = collectingLogger();
    const immichHttp = createHttpClient({
      baseUrl: config.immichHome,
      headers: { "x-api-key": config.immichToken },
      timeoutMs: 5000,
      maxRetries: 0,
      retryBaseMs: 10,
      logger,
    });
    const llmHttp = createHttpClient({
      baseUrl: config.llmBaseUrl,
      timeoutMs: 5000,
      maxRetries: 0,
      retryBaseMs: 10,
      logger,
    });
    const immichClient = createImmichClient(immichHttp);
    const llmClient = createLlmClient({ http: llmHttp });
    const summary = await run({
      config,
      immich: immichClient,
      llm: llmClient,
      tags: new TagResolver(immichClient, logger),
      locations: new LocationResolver(immichClient, logger),
      basePrompt: "Base prompt.\n\n{{FRAMES_BLOCK}}",
      model: await resolveModel(llmHttp, config.llmModel, logger),
      logger,
      frames: config.frames,
    });

    assert.equal(summary.processed, 1);
    assert.equal(summary.errors, 0);
    const prompt = (llmRequests[0] as { messages: Array<{ content: Array<{ text?: string }> }> })
      .messages[0]?.content[0]?.text;
    assert.match(prompt ?? "", /- "art": A painting or drawing\./);

    const order = writes.map((write) => `${write.method} ${write.path}`);
    assert.deepEqual(order, [
      "PATCH /assets/asset-1",
      "POST /tags",
      "POST /tags",
      "PUT /tags/assets",
      "POST /albums",
      "PUT /albums/album-art/assets",
      "PUT /assets",
      "PUT /assets/asset-1/metadata",
    ]);
    assert.deepEqual(writes.find((write) => write.path === "/assets")?.body, {
      ids: ["asset-1"],
      visibility: "archive",
    });
    assert.deepEqual(writes.find((write) => write.path === "/assets/asset-1/metadata")?.body, {
      items: [{ key: "immich-tagger:version", value: { version: 2 } }],
    });
  } finally {
    await immich.close();
    await llm.close();
    await rm(pendingDir, { recursive: true, force: true });
  }
});
