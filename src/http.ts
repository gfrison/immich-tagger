import type { Logger } from "./logger.js";

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/**
 * Immich 4 reports an unknown asset, metadata key or thumbnail as HTTP 400 with a
 * "not found" message instead of a 404, so both shapes have to count as missing.
 */
export function isNotFound(error: unknown): boolean {
  return (
    error instanceof HttpError && (error.status === 404 || (error.status === 400 && /\bnot found\b/i.test(error.body)))
  );
}

/** Raised when the API key lacks a permission; retrying another asset cannot help. */
export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionError";
  }
}

export function isPermissionDenied(error: unknown): boolean {
  return error instanceof HttpError && error.status === 403;
}

/**
 * Immich reports "already exists" for a tag or an album either as 409 or as a
 * 400/422 whose body says so. Callers recover by re-reading the list and reusing
 * whatever the other writer created, or by treating the attachment as a no-op.
 */
export function isDuplicateError(error: unknown): boolean {
  if (!(error instanceof HttpError)) {
    return false;
  }
  if (error.status === 409) {
    return true;
  }
  const body = error.body.toLowerCase();
  return (
    (error.status === 400 || error.status === 422) &&
    (body.includes("exist") || body.includes("duplicate") || body.includes("already"))
  );
}

/** Immich answers a scoped key with "Missing required permission: asset.view". */
export function missingPermissionName(error: unknown): string | undefined {
  if (!(error instanceof HttpError)) {
    return undefined;
  }
  return /missing required permission:\s*"?([\w.]+)"?/i.exec(error.body)?.[1];
}

export interface HttpClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxRetries: number;
  retryBaseMs: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: Pick<Logger, "warn">;
}

export interface BinaryResponse {
  data: Buffer;
  contentType: string;
  status: number;
}

export interface HttpClient {
  readonly baseUrl: string;
  json<T>(path: string, init?: RequestInit): Promise<T>;
  binary(path: string, init?: RequestInit): Promise<BinaryResponse>;
}

export function joinUrl(baseUrl: string, path: string): string {
  if (!path) {
    return baseUrl;
  }
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const base = baseUrl.replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

export function parseRetryAfter(header: string | null): number | undefined {
  if (!header) {
    return undefined;
  }
  const trimmed = header.trim();
  if (trimmed === "") {
    return undefined;
  }
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    // A numeric header is always seconds, never a date, and a negative wait is junk.
    return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) {
    return Math.max(0, date - Date.now());
  }
  return undefined;
}

function errorLabel(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

export function createHttpClient(options: HttpClientOptions): HttpClient {
  const doFetch = options.fetchFn ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;

  function backoffMs(attempt: number): number {
    return options.retryBaseMs * 2 ** attempt + Math.floor(random() * options.retryBaseMs);
  }

  async function request(path: string, init: RequestInit | undefined): Promise<Response> {
    const url = joinUrl(options.baseUrl, path);
    const headers = new Headers(options.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }

    let attempt = 0;
    for (;;) {
      const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
      const callerSignal = init?.signal;
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

      let response: Response;
      try {
        response = await doFetch(url, { ...init, headers, signal });
      } catch (error) {
        if (callerSignal?.aborted) {
          throw error;
        }
        if (attempt >= options.maxRetries) {
          throw new Error(`request failed after ${attempt + 1} attempt(s): ${url} (${errorLabel(error)})`);
        }
        const delay = backoffMs(attempt);
        options.logger?.warn(`request error (${errorLabel(error)}), retrying in ${delay}ms: ${url}`);
        await sleep(delay);
        attempt += 1;
        continue;
      }

      if (response.status === 429 || response.status >= 500) {
        const body = await response.text().catch(() => "");
        if (attempt >= options.maxRetries) {
          throw new HttpError(
            `HTTP ${response.status} after ${attempt + 1} attempt(s): ${url}: ${truncate(body, 500)}`,
            response.status,
            url,
            body,
          );
        }
        const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
        const delay = retryAfter ?? backoffMs(attempt);
        options.logger?.warn(`HTTP ${response.status}, retrying in ${delay}ms: ${url}`);
        await sleep(delay);
        attempt += 1;
        continue;
      }

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new HttpError(
          `HTTP ${response.status} ${response.statusText}: ${url}: ${truncate(body, 500)}`,
          response.status,
          url,
          body,
        );
      }

      return response;
    }
  }

  return {
    baseUrl: options.baseUrl,
    async json<T>(path: string, init?: RequestInit): Promise<T> {
      const response = await request(path, init);
      const text = await response.text();
      if (text.trim() === "") {
        return undefined as T;
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error(`invalid JSON response from ${joinUrl(options.baseUrl, path)}: ${truncate(text, 300)}`);
      }
    },
    async binary(path: string, init?: RequestInit): Promise<BinaryResponse> {
      const response = await request(path, init);
      const data = Buffer.from(await response.arrayBuffer());
      const contentType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]?.trim();
      return { data, contentType: contentType || "application/octet-stream", status: response.status };
    },
  };
}
