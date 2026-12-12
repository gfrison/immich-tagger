import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError, createHttpClient, isDuplicateError, joinUrl, parseRetryAfter } from "../src/http.js";
import { sendJson, sendText, silentLogger, startServer } from "./helpers.js";

test("joinUrl handles slashes and absolute URLs", () => {
  assert.equal(joinUrl("http://host/api", "/assets"), "http://host/api/assets");
  assert.equal(joinUrl("http://host/api/", "assets"), "http://host/api/assets");
  assert.equal(joinUrl("http://host/api", "http://other/x"), "http://other/x");
});

test("parseRetryAfter handles seconds, dates and garbage", () => {
  assert.equal(parseRetryAfter("2"), 2000);
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter("1.5"), 1500);
  assert.equal(parseRetryAfter("soon"), undefined);
  assert.equal(parseRetryAfter(null), undefined);
  assert.equal(parseRetryAfter(""), undefined);
  assert.equal(parseRetryAfter("   "), undefined);
  // A negative wait is junk, and must not be read as a date that has already passed.
  assert.equal(parseRetryAfter("-5"), undefined);
  const future = new Date(Date.now() + 5000).toUTCString();
  const parsed = parseRetryAfter(future);
  assert.ok(parsed !== undefined && parsed > 1000 && parsed <= 5000);
});

test("isDuplicateError recognizes how Immich reports already-exists", () => {
  assert.equal(isDuplicateError(new HttpError("x", 409, "u", "")), true);
  assert.equal(isDuplicateError(new HttpError("x", 400, "u", "Tag already exists")), true);
  assert.equal(isDuplicateError(new HttpError("x", 422, "u", "Duplicate name")), true);
  assert.equal(isDuplicateError(new HttpError("x", 400, "u", "Asset already in album")), true);
  assert.equal(isDuplicateError(new HttpError("x", 400, "u", "not found")), false);
  assert.equal(isDuplicateError(new HttpError("x", 500, "u", "already exists")), false);
  assert.equal(isDuplicateError(new Error("already exists")), false);
  assert.equal(isDuplicateError(undefined), false);
});

test("sends auth headers and parses JSON", async () => {
  const server = await startServer((request, response) => {
    sendJson(response, 200, { ok: true, path: request.url });
  });
  try {
    const http = createHttpClient({
      baseUrl: server.url,
      headers: { "x-api-key": "secret" },
      timeoutMs: 5000,
      maxRetries: 0,
      retryBaseMs: 10,
    });
    const body = await http.json<{ ok: boolean; path: string }>("/hello?x=1");
    assert.deepEqual(body, { ok: true, path: "/hello?x=1" });
    assert.equal(server.requests[0]?.headers["x-api-key"], "secret");
  } finally {
    await server.close();
  }
});

test("returns undefined for empty responses", async () => {
  const server = await startServer((_request, response) => {
    response.statusCode = 204;
    response.end();
  });
  try {
    const http = createHttpClient({ baseUrl: server.url, timeoutMs: 5000, maxRetries: 0, retryBaseMs: 10 });
    const body = await http.json<undefined>("/empty", { method: "PUT" });
    assert.equal(body, undefined);
  } finally {
    await server.close();
  }
});

test("returns binary data with its content type", async () => {
  const payload = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  const server = await startServer((_request, response) => {
    response.statusCode = 200;
    response.setHeader("content-type", "image/jpeg; charset=binary");
    response.end(payload);
  });
  try {
    const http = createHttpClient({ baseUrl: server.url, timeoutMs: 5000, maxRetries: 0, retryBaseMs: 10 });
    const result = await http.binary("/thumb");
    assert.deepEqual(result.data, payload);
    assert.equal(result.contentType, "image/jpeg");
    assert.equal(result.status, 200);
  } finally {
    await server.close();
  }
});

test("throws HttpError on 4xx without retrying", async () => {
  const server = await startServer((_request, response) => {
    sendJson(response, 404, { message: "not found" });
  });
  try {
    const http = createHttpClient({ baseUrl: server.url, timeoutMs: 5000, maxRetries: 3, retryBaseMs: 10 });
    await assert.rejects(
      () => http.json("/missing"),
      (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.status, 404);
        assert.match(error.body, /not found/);
        return true;
      },
    );
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("honors Retry-After on 429", async () => {
  let calls = 0;
  const server = await startServer((_request, response) => {
    calls += 1;
    if (calls === 1) {
      response.statusCode = 429;
      response.setHeader("retry-after", "2");
      response.end("slow down");
      return;
    }
    sendJson(response, 200, { done: true });
  });
  const sleeps: number[] = [];
  try {
    const http = createHttpClient({
      baseUrl: server.url,
      timeoutMs: 5000,
      maxRetries: 2,
      retryBaseMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      logger: silentLogger,
    });
    assert.deepEqual(await http.json("/limited"), { done: true });
    assert.deepEqual(sleeps, [2000]);
    assert.equal(server.requests.length, 2);
  } finally {
    await server.close();
  }
});

test("retries 5xx with exponential backoff and then succeeds", async () => {
  let calls = 0;
  const server = await startServer((_request, response) => {
    calls += 1;
    if (calls < 3) {
      sendJson(response, 503, { message: "unavailable" });
      return;
    }
    sendJson(response, 200, { ok: true });
  });
  const sleeps: number[] = [];
  try {
    const http = createHttpClient({
      baseUrl: server.url,
      timeoutMs: 5000,
      maxRetries: 3,
      retryBaseMs: 100,
      random: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      logger: silentLogger,
    });
    assert.deepEqual(await http.json("/flaky"), { ok: true });
    assert.deepEqual(sleeps, [100, 200]);
  } finally {
    await server.close();
  }
});

test("gives up after the retry budget", async () => {
  const server = await startServer((_request, response) => {
    sendText(response, 500, "boom");
  });
  try {
    const http = createHttpClient({
      baseUrl: server.url,
      timeoutMs: 5000,
      maxRetries: 1,
      retryBaseMs: 10,
      sleep: async () => {},
      logger: silentLogger,
    });
    await assert.rejects(() => http.json("/always-fails"), HttpError);
    assert.equal(server.requests.length, 2);
  } finally {
    await server.close();
  }
});

test("retries network failures", async () => {
  let calls = 0;
  const http = createHttpClient({
    baseUrl: "http://unused",
    timeoutMs: 100,
    maxRetries: 2,
    retryBaseMs: 1,
    sleep: async () => {},
    logger: silentLogger,
    fetchFn: async () => {
      calls += 1;
      if (calls < 3) {
        throw new Error("connection reset");
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(await http.json("/x"), { ok: true });
  assert.equal(calls, 3);
});

test("times out a hanging request", async () => {
  const server = await startServer(async (_request, response) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    response.end("late");
  });
  try {
    const http = createHttpClient({ baseUrl: server.url, timeoutMs: 20, maxRetries: 0, retryBaseMs: 10 });
    await assert.rejects(() => http.json("/slow"), /request failed after 1 attempt/);
  } finally {
    await server.close();
  }
});

test("aborts immediately when the caller signal is aborted, without retrying", async () => {
  let calls = 0;
  const controller = new AbortController();
  controller.abort();
  const http = createHttpClient({
    baseUrl: "http://unused",
    timeoutMs: 5000,
    maxRetries: 5,
    retryBaseMs: 1,
    sleep: async () => {},
    logger: silentLogger,
    fetchFn: async () => {
      calls += 1;
      const error = new Error("This operation was aborted");
      error.name = "AbortError";
      throw error;
    },
  });
  await assert.rejects(() => http.json("/x", { signal: controller.signal }), /aborted/i);
  assert.equal(calls, 1, "an aborted caller signal must not consume the retry budget");
});

test("throws a clear error when a 2xx body is not valid JSON", async () => {
  const server = await startServer((_request, response) => {
    sendText(response, 200, "<html>not json</html>", "application/json");
  });
  try {
    const http = createHttpClient({ baseUrl: server.url, timeoutMs: 5000, maxRetries: 0, retryBaseMs: 10 });
    await assert.rejects(
      () => http.json("/bad"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /invalid JSON response/);
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test("does not leak the API token in errors", async () => {
  const server = await startServer((_request, response) => {
    sendText(response, 500, "internal error");
  });
  try {
    const http = createHttpClient({
      baseUrl: server.url,
      headers: { "x-api-key": "super-secret-token" },
      timeoutMs: 5000,
      maxRetries: 0,
      retryBaseMs: 10,
    });
    await assert.rejects(
      () => http.json("/fail"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /super-secret-token/);
        return true;
      },
    );
  } finally {
    await server.close();
  }
});
