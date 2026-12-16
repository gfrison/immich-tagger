# immich-tagger

A small TypeScript/Node CLI that walks your Immich library by ingestion date, sends new photos to a local OpenAI-compatible vision model, and writes the result back to Immich:

- tags are created or reused and attached to the asset
- the description is filled in when the asset has none
- optional frames can file the asset into an album, archive it, or move it to the trash
- a hidden `immich-tagger:version` marker prevents reprocessing; raise the version to process assets again

All settings live in a `config.yaml` in the working directory; the Immich API key comes from the environment, and any scalar setting can be overridden by an uppercase environment variable. The whole log goes to stdout.

It runs on plain `fetch` and built-in Node APIs. The only runtime dependency is the `yaml` parser used for `config.yaml`.

## Requirements

- Node.js 20.3 or newer (the HTTP client uses `AbortSignal.any`)
- An Immich server and API key (tested against the Immich 4 API: lowercase `visibility` values, the parallel-array `/timeline/bucket` response, and `PATCH /assets/{id}`)
- A vision-capable OpenAI-compatible LLM server (defaults to `http://127.0.0.1:8080`)

## Install

```bash
npm install
npm run build
```

## Quick start

The program reads every setting from `config.yaml` in the working directory; only the Immich API key is required from the environment. A missing `config.yaml` is a fatal error. This repository ships a fully commented `config.yaml`; copy it to your working directory and trim it to taste.

```bash
export HIMMICH_API_TOKEN="your-api-key"

npm start
```

`npm start` loads `.env` from the project directory if it exists (via Node's `--env-file-if-exists`), so the API key can live there instead of being exported. Variables already exported in the shell take precedence over the file.

The config file does not have to sit in the working directory under the name `config.yaml`: pass its path as the program's single argument (`node dist/src/index.js /path/to/tagger.yaml`).

A dry run that calls the LLM but writes nothing: set `dry_run: true` in `config.yaml`.

To classify and apply frames, list them under `frames:` in `config.yaml` (see [Frames](#frames)).

## Docker

A multi-stage `Dockerfile` builds a small `node:24-alpine` image, and GitHub Actions ([`.github/workflows/docker.yml`](.github/workflows/docker.yml)) runs the test suite and publishes it to the GitHub Container Registry as `ghcr.io/gfrison/immich-tagger`, tagged `latest` (main branch), the release version (`v*` tags) and the commit SHA.

The container is one run of the program: it exits when the pass is done (`0` success, `1` retryable failures). Schedule it from the host, pulling the image first:

```bash
docker pull ghcr.io/gfrison/immich-tagger
docker run --rm --network host \
  --env-file /srv/immich-tagger/tagger.env \
  -v /srv/immich-tagger:/data \
  ghcr.io/gfrison/immich-tagger
```

- **The mounted folder** is the working directory (`/data`): keep `config.yaml` there (or pass another path as the single container argument), and it receives `.pending/`, `.running` and `.tagger.lock`. A missing `prompts/tag-image.md` is seeded from the image on first run and never overwritten. The folder must be writable by the image user (uid 1000).
- **Environment**: `HIMMICH_API_TOKEN` (or `IMMICH_API_TOKEN`) is required, any scalar setting can be overridden as described below, and `LOG_FILE` (for example `/data/tagger.log`) additionally appends every log line to a file — stdout remains the primary log. `--env-file` or `-e` both work.
- **Network**: `--network host` keeps `127.0.0.1` pointing at the host, which is what the default LLM address expects. On a bridge network, set `LLM_BASE_URL` (and `IMMICH_URL` if needed) to addresses reachable from the container.
- **Concurrency**: the entrypoint takes a non-blocking `flock` in the data folder and removes a leftover `.running` marker first, so two containers sharing the folder never run at once and a killed run (docker kill, host crash) cannot block the next one. A blocked start logs one line and exits `0`.
- **Stopping**: `docker stop` sends SIGTERM; the app removes the marker and exits `143`. Do not wrap the run in a `Restart=on-failure` unit — a stopped container would be restarted in a loop.
- **Public package**: pulling needs no login. If a package is ever private, log in once on the host with a classic PAT carrying `read:packages`: `echo $TOKEN | docker login ghcr.io -u gfrison --password-stdin`.

## Configuration

### Environment variables

The Immich API key is the one required setting from the environment; `LOG_FILE` is the only other variable the program reads directly:

| Variable | Description |
| --- | --- |
| `HIMMICH_API_TOKEN` | **required** Immich API key. `IMMICH_API_TOKEN` is accepted as a fallback. |
| `LOG_FILE` | Optional. Appends every log line to this file as well; stdout stays the primary log. Not a `config.yaml` key. |

Every scalar root property of `config.yaml` can also be overridden with an environment variable named after the uppercased key: `immich_url` → `IMMICH_URL`, `llm_base_url` → `LLM_BASE_URL`, `dry_run` → `DRY_RUN`, and so on. The environment wins over the file. Booleans accept `true`/`false` (case-insensitive), numbers must be valid integers or floats, and a malformed value is a startup error naming the variable. Structured properties (`frames`, `asset_types`, `chat_template_kwargs`) are file-only. Every other environment variable is ignored, including the former `HIMMICH_HOME` and `FRAMES_FILE`.

### config.yaml

`config.yaml` (the default name, resolved from the working directory — or from the path given as the program's single argument) holds every setting. A missing file is a startup error; an empty file is valid and takes every default, except `immich_url`, which stays required. Keys are flat and snake_case, and an unknown key is rejected with the list of allowed ones.

| Key | Default | Description |
| --- | --- | --- |
| `immich_url` | none, **required** | Immich base URL. `/api` is appended if missing. Overridable with `IMMICH_URL`. |
| `llm_base_url` | `http://127.0.0.1:8080` | OpenAI-compatible server. `/v1` is appended when the URL has no path. |
| `llm_model` | first model from `/v1/models` | Model name. |
| `llm_api_key` | unset | Sent as `Authorization: Bearer ...` when set. |
| `llm_prompt_file` | `prompts/tag-image.md` | Prompt file, relative to the working directory. |
| `llm_max_tokens` | `300` | Maximum completion tokens. |
| `llm_timeout_ms` | `120000` | LLM request timeout. A timed-out request is retried, so a hung server costs up to `llm_timeout_ms × (http_max_retries + 1)` per asset. |
| `llm_temperature` | unset | Optional sampling temperature. |
| `reasoning_effort` | `none` | Sent as `reasoning_effort`. `none` turns thinking off on reasoning-capable models. |
| `chat_template_kwargs` | unset | Mapping merged into the request, e.g. `{enable_thinking: false}`. |
| `llm_concurrency` | `1` | Assets (and LLM requests) processed at once. Match llama-server's `-np` slots. |
| `thumbnail_size` | `thumbnail` | Image sent to the model: `thumbnail`, `preview` or `fullsize`. |
| `tagger_version` | `1` | Processing version written to every asset. Raise it to reprocess the library. |
| `version_key` | `immich-tagger:version` | Metadata key holding the processing version. |
| `frames` | `[]` | Frames scored by the model for every image. See [Frames](#frames). |
| `scan_order` | `desc` | `desc` = newest ingestion first, `asc` = oldest first. |
| `stop_on_visited_bucket` | `true` | Stop when a whole timeline bucket is already at the current version. |
| `max_buckets` | unset | Process at most this many buckets. |
| `asset_types` | `[IMAGE]` | Immich asset types to process, e.g. `[IMAGE, VIDEO]`. |
| `asset_visibility` | `timeline` | One of `archive`, `timeline`, `hidden`, `locked`, or `all` (no filter). Case-insensitive. |
| `immich_timeout_ms` | `30000` | Immich request timeout. A timeout is retried like a network error. |
| `http_max_retries` | `3` | Retries for 429, 5xx, request timeouts and network errors. |
| `retry_base_ms` | `500` | Base for exponential backoff (429 honors `Retry-After`). |
| `tag_vocab_limit` | `200` | Existing tag names sent to the model as preferred vocabulary. |
| `max_tags` | `10` | Maximum tags kept from the model per asset. Tags from matching frames are added on top. |
| `max_description_words` | `20` | Maximum description length. |
| `max_tag_length` | `64` | Maximum tag name length. |
| `overwrite_description` | `false` | Replace non-empty descriptions too. |
| `dry_run` | `false` | Call the LLM but write nothing: no Immich writes, and `.pending` is left exactly as it was because the run works from an in-memory queue. |
| `running_file` | `.running` | Marker file used to prevent concurrent runs. |
| `pending_dir` | `.pending` | Work queue: one file per pending asset id. |
| `max_attempts` | `3` | Failed attempts before an asset is logged and skipped. |

## API key permissions

Immich scopes API keys. This tool needs the following, and stops with a clear message on the first `403` if one is missing:

| Permission | Used for |
| --- | --- |
| `asset.read` | timeline buckets, asset lookup, version-marker lookup |
| `asset.view` | downloading the thumbnail that is sent to the model |
| `asset.update` | writing the description, the version marker and archiving |
| `tag.read`, `tag.create`, `tag.asset` | reading the vocabulary, creating missing tags, attaching them |
| `map.search` | optional: reverse geocoding when EXIF carries no place names |
| `album.read`, `album.create`, `albumAsset.create` | only when a frame sets `album` |
| `asset.delete` | only when a frame sets `delete: true` |

At startup the tool reads `GET /api-keys/me` and warns about anything missing. The album and delete scopes are only checked when your frames use those actions. A key with the single `all` permission also works.

## Speeding up tagging

Nearly all of the wall-clock time is the vision model, so start there. Each `LLM` log line now shows its duration plus the `in=`/`out=` token counts (when the server reports usage), which tells you whether prefill (big `in`, from the image and prompt) or generation (big `out`, from thinking or a long answer) dominates.

- **Turn thinking off.** For a "describe this photo in 20 words" task, reasoning tokens are pure overhead. Set `reasoning_effort: none` (the default), or `chat_template_kwargs: {enable_thinking: false}` for Qwen-style chat templates. To do it for every client, start llama-server with `--reasoning-budget 0` or `--reasoning-effort off`.
- **Keep the token budget small.** `llm_max_tokens` (default 300) is already generous for a short description plus a tag list. A thinking model with a small budget can spend it all on reasoning and return empty content, which the parser then rejects.
- **Send a smaller image.** `thumbnail_size: thumbnail` (the default) instead of `preview` cuts the vision tokens, and therefore the prefill time, sharply. On llama-server, `--image-min-tokens` does the same for dynamic-resolution models.
- **Shrink the prompt.** `tag_vocab_limit` (default 200) puts up to 200 existing tag names into every request. Set it to `0` if you do not need the model to reuse your vocabulary.
- **Parallelism.** `llm_concurrency` (default `1`) processes that many assets at once, one LLM request each. Start llama-server with `-np N` (N slots) and set `llm_concurrency` to the same N; throughput then scales close to linearly until the GPU is saturated. Each `LLM ...` log line carries its own duration, and the final `DONE` line reports the total elapsed time, so the effect is easy to measure.

## How it works

1. Timeline scan: `GET /timeline/buckets` and `GET /timeline/bucket` with `orderBy=createdAt`, so assets are ordered by when they were added to Immich, not by when the photo was taken.
2. Version check: for each asset, `GET /assets/{id}/metadata/immich-tagger:version`. An asset is skipped when the stored version is at least the configured one (`tagger_version` in `config.yaml`). A missing or unreadable marker counts as version `0`, so new assets are processed.
3. Stop rule: if every asset in a non-empty bucket is already at the current version, the program stops. With the default `desc` order this assumes processing is contiguous from the newest end. Set `scan_order: asc`, `stop_on_visited_bucket: false`, or `max_buckets` if that assumption does not hold for your library.
4. Image and prompt: the thumbnail is downloaded and sent as a base64 `image_url` data URL together with the prompt.
5. Location context: when EXIF GPS exists, city/state/country already stored by Immich are used; otherwise `GET /map/reverse-geocode` resolves the coordinates (cached, failures are non-fatal). The result is added to the prompt as context only.
6. LLM contract: the model must return strict JSON:
   ```json
   { "description": "one sentence, max 20 words", "tags": ["lowercase", "keywords"], "frames": {"frame-name": 0.0} }
   ```
   Tags are grounded in visible content only: no minimum, an empty list is valid, and nothing is invented. The parser strips code fences, validates types, lowercases/dedupes tags, truncates the description at a word boundary, caps the tag count, and clamps frame scores to `0..1`.
7. Frame actions: each frame whose score reaches its `threshold` is applied. Frame tags are merged with the model tags. For `album`, `archive` and `delete`, the highest-priority matching frame that explicitly sets the property wins. A resolved `delete: true` moves the asset to the trash and skips the other writes.
8. Write back: description first (`PATCH /assets/{id}`), then tags (`POST /tags` for missing names, `PUT /tags/assets` to attach), then the album (`POST /albums` when missing, `PUT /albums/{id}/assets`), then archive (`PUT /assets` with `visibility: archive`), and finally the version marker (`PUT /assets/{id}/metadata`) only if everything succeeded. A partial failure is retried on the next run.
9. Running marker: `.running` is created at startup and holds the pid and start time. If it already exists and its pid is still alive, the program quits immediately. It is removed on normal exit, error and `SIGINT`/`SIGTERM`/`SIGHUP`. After a crash or `SIGKILL` the pid is gone, so the next run takes the marker over automatically. To stop a running instance, `npm run stop` reads the pid from `.running` and sends `SIGTERM`.

### Resume and the pending queue

`.pending/` is a persistent work queue, with one empty file per asset id that is not at the current version (the file name is the asset id), so a restart does not have to rescan the library.

1. Fetch: when `.pending` is empty or missing, the timeline scan runs and creates a file for every asset below the current version. Files that already exist are left untouched, so a re-fetch never resets attempt counts.
2. Drain: each queued asset is processed one by one. Before calling the LLM the marker is checked again (a crash between marker write and file delete is skipped without an LLM call), and assets that no longer exist or have no thumbnail are dropped. A dropped asset is not re-queued for the rest of the run, so a permanently missing thumbnail cannot loop. On success the file is deleted.
3. Failure: the file stays and its content becomes `attempts=N`. When `N >= max_attempts` the asset is logged and skipped.
4. Exhaustion: when every remaining file has reached `max_attempts`, a fetch runs. If it adds no new ids, the program quits; otherwise the new ids are processed.
5. Retry later: after a pass with retryable failures the process exits with code `1` instead of hammering the queue, so systemd can restart it later.

The queue only saves work. The `immich-tagger:version` marker decides what gets processed, and the queue may be stale. Asset ids are validated before they are used as file names, and non-id files (dotfiles, subdirectories) are ignored. Delete `.pending` at any time to force a fresh fetch.

For systemd, keep the running marker in an ephemeral runtime directory so it cannot go stale, but keep `.pending` on persistent storage. Both paths are `config.yaml` keys:

```ini
[Service]
WorkingDirectory=/opt/immich-tagger
RuntimeDirectory=immich-tagger
RuntimeDirectoryPreserve=no
Restart=on-failure
RestartSec=30
```

with `running_file: /run/immich-tagger/.running` in `/opt/immich-tagger/config.yaml`.

### Tag hygiene

Tags are normalized before use: lowercase, trimmed, collapsed whitespace, leading `#` removed, `/` flattened to `-`, max 64 characters, deduplicated case-insensitively, max 10 from the model per asset (frame tags are added on top). Existing Immich tags are matched case-insensitively, so the model returning `Dog` reuses the existing `dog` tag.

### What it changes in Immich

- Adds tags (visible in the UI).
- Fills empty descriptions (visible in the UI).
- Adds assets to albums when a frame sets `album`.
- Archives assets when a frame resolves `archive: true`.
- Moves assets to the trash when a frame resolves `delete: true`.
- Sets hidden key-value metadata `immich-tagger:version`.

Attaching a tag the asset already has, or filing it into an album it is already in, is a no-op: the `duplicate` answers Immich gives for those are ignored, not counted as errors.

It never removes tags, never overwrites a non-empty description unless `overwrite_description: true`, and never permanently deletes an asset. A frame can only move it to the trash, which Immich lets you restore.

## The prompt

`prompts/tag-image.md` defines the JSON contract and the grounding rules. The program fills three optional blocks at request time:

- the frames from `config.yaml`, injected at `{{FRAMES_BLOCK}}` (the block is removed when no frames are configured),
- the existing Immich tag vocabulary (capped by `tag_vocab_limit`),
- location context when GPS data is available.

Edit the file freely; keep the JSON schema intact so the parser can read the response.

## Frames

Frames are optional. List them under `frames:` in `config.yaml` and the model scores every frame for every image, alongside the usual description and tags. Without the key (or with an empty list) the prompt asks for an empty frames object and the rest works as before.

```yaml
tagger_version: 1
frames:
  - name: art
    priority: 10
    trigger: "Image downloaded from a website or social network (not taken with the phone) made with artistic intent: painting, drawing, illustration or digital artwork. Not a chart, diagram, screenshot, document or plain product photo."
    album: art
    archive: false
    tags: [art]
    delete: false
    threshold: 0.7
```

The processing version is the top-level `tagger_version` key. It is written to every processed asset as `immich-tagger:version` (the stored value is `{"version": N}`, because Immich metadata values are JSON objects). An asset is processed when its stored version is missing or lower than this value, and skipped when it is equal or higher. Bump it after changing the prompt or the frames to reprocess the library; keep it the same to skip work already done.

| Field | Required | Default | Meaning |
| --- | --- | --- | --- |
| `name` | yes | none | Unique lowercase slug (`[a-z0-9][a-z0-9_-]*`). It is also the key in the model's `frames` object. |
| `trigger` | yes | none | What the frame looks like, in plain language. It is injected into the prompt. |
| `priority` | no | `0` | Higher wins when matching frames disagree. |
| `album` | no | no album | Album to add the asset to. |
| `archive` | no | no opinion | `true` archives the asset. `false` means "do not archive", not "unarchive". |
| `tags` | no | `[]` | Extra tags attached when the frame matches. |
| `delete` | no | no opinion | `true` moves the asset to the trash. |
| `threshold` | no | `0.7` | Minimum confidence for the frame to match. Greater than `0` and at most `1`: a frame the model did not score never matches, so `0` would mean "match every image". |

The model returns a confidence from 0 to 1 for every frame, and the tagger applies the threshold. Every frame at or above its threshold matches, and the tags of all matches are merged. For `album`, `archive` and `delete`, only frames that explicitly set the field compete: the highest priority wins, and a tie goes to the frame listed first. A resolved `delete: true` takes over: the asset goes to the trash and the run skips album, archive, tag writes and the version marker.

To see how your frames score against real photos before applying anything, copy the `frames:` list out of `config.yaml` into a standalone file (a mapping with a `frames:` list, and optionally `version:`) and run the evaluation script:

```bash
npm run build
npm run eval:frames -- --frames my-frames.yaml --dir ~/Pictures --limit 20
```

It prints the frame scores, the resolved actions, tags and description for each image. It only reads the images and calls the LLM; it writes nothing to Immich. Pass `--model` or `--base-url` when the defaults do not fit.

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
.github/workflows/docker.yml  tests and publishes the image to GHCR
```

## Known limitations

- The stop rule can miss older unprocessed assets behind a fully processed bucket when scanning `desc`. Use `stop_on_visited_bucket: false` for a full scan.
- The version marker is not private: anyone with `asset.read` can see it. It is hidden from the normal UI, not from the API.
- Raising the version reprocesses every asset below it, including ones whose tags or description you edited by hand.
- `fullsize` thumbnails may redirect to the original download endpoint, which needs an additional permission. The default `thumbnail` and `preview` are safe.
- If your Immich version does not expose an asset's description, the program keeps it untouched by default. Set `overwrite_description: true` to write anyway.
- Videos are skipped by default (`asset_types: [IMAGE]`).
- Frame actions need the matching Immich permissions (album scopes, `asset.delete`). Without them the run stops on the first `403`.
- Frame confidences are the model's own estimates. A threshold that works for one vision model may need retuning for another; `npm run eval:frames` is the quick way to check.
- `delete: true` only moves the asset to the trash. Nothing is permanently erased.
- A stale `.running` file blocks startup until you delete it (the Docker entrypoint clears a leftover marker at startup, so containers are unaffected).
- The LLM URL is configurable: pointing it at a remote server sends your images off the machine.
