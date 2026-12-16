# Development

## Requirements

- Node.js 20.3 or newer (the HTTP client uses `AbortSignal.any`)
- An Immich server and API key (tested against the Immich 4 API: lowercase `visibility` values, the parallel-array `/timeline/bucket` response, and `PATCH /assets/{id}`)
- A vision-capable OpenAI-compatible LLM server (defaults to `http://127.0.0.1:8080`)

## Tests

```bash
npm test
```

This compiles the project and runs the full suite with Node's built-in test runner:

- config.yaml parsing: missing file, invalid YAML, unknown keys, per-key type and range validation, defaults and URL normalization; uppercase environment variables override the scalar root settings and the API key comes from the environment
- HTTP client: auth, JSON/binary, 4xx, 429 `Retry-After`, 5xx backoff, retry exhaustion, network retry, timeout, token redaction
- Immich client endpoints
- LLM request shape, response extraction, serial queue (max concurrency 1), model discovery
- prompt building (vocabulary cap, location block, frames injection)
- LLM output parsing/validation/normalization, including frame scores
- frames YAML loading/validation (threshold must be above 0), threshold and priority conflict resolution, and an unscored frame never matching
- version gating: numeric/string values, missing or unreadable metadata, threshold at the configured version
- tag resolution, creation, duplicate-race retry, one create shared by concurrent assets, attachment
- album resolution, creation, duplicate-race recovery, one create shared by concurrent assets, attachment
- location resolution, caching and graceful degradation
- pending queue: attempts parsing, unsafe id rejection, enqueue without resetting attempts, idempotent removal, and the in-memory queue a dry run uses
- running marker creation, guard, idempotent removal
- runner orchestration: stop rule, filters, limits, ordering, description policy, write ordering, failure handling, frame actions, version skips and reprocessing, and a dry run that writes nothing and leaves `.pending` untouched
- runner counters: each bucket, asset and version skip is counted once per run
- end-to-end runs against fake Immich + LLM HTTP servers, including a second run that stops immediately, a version bump that reprocesses, and a frame run that archives and files an asset
- process-level tests: `.running` cleanup on `SIGTERM`, `SIGINT` and `SIGHUP`, the startup log that reports the configured version and frame count, the fatal error when `config.yaml` is missing, stdout-only logging, immediate exit when the marker already exists, the config file passed as an argument, and `LOG_FILE` mirroring stdout

## Project layout

```
src/
  index.ts            entry point, .running guard, signal cleanup, exit codes
  config.ts           config.yaml loading and validation, URL normalization
  http.ts             fetch wrapper: auth, timeout, retry/backoff
  immich.ts           Immich REST client
  llm.ts              OpenAI-compatible client, bounded request queue, model discovery
  prompt.ts           prompt loading and context injection
  parser.ts           LLM JSON parsing, validation and normalization
  frames.ts           frame validation, prompt block and priority resolution
  version.ts          processing-version metadata helpers
  tags.ts             case-insensitive tag resolution and attachment
  albums.ts           case-insensitive album resolution and attachment
  location.ts         EXIF location and reverse-geocode fallback
  queue.ts            .pending work queue
  running-marker.ts   .running lifecycle
  runner.ts           orchestration
prompts/tag-image.md  the LLM instruction
config.yaml           the configuration file (required)
scripts/eval-frames.mjs  scores real photos against a frames file
tests/                node:test suite
Dockerfile            container image (node:24-alpine, multi-stage)
docker-entrypoint.sh  container entrypoint: folder lock, stale-marker cleanup, prompt seeding
.github/dependabot.yml        weekly update PRs for npm dependencies and actions
.github/workflows/docker.yml  tests and publishes the image to GHCR
.github/workflows/codeql.yml  CodeQL code scanning
.github/workflows/scorecard.yml  OpenSSF Scorecard analysis
SECURITY.md                   how to report a vulnerability
```
