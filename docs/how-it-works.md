# How it works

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

## Resume and the pending queue

`.pending/` is a persistent work queue, with one empty file per asset id that is not at
the current version (the file name is the asset id), so a restart does not have to
rescan the library.

1. Fetch: when `.pending` is empty or missing, the timeline scan runs and creates a file for every asset below the current version. Files that already exist are left untouched, so a re-fetch never resets attempt counts.
2. Drain: each queued asset is processed one by one. Before calling the LLM the marker is checked again (a crash between marker write and file delete is skipped without an LLM call), and assets that no longer exist or have no thumbnail are dropped. A dropped asset is not re-queued for the rest of the run, so a permanently missing thumbnail cannot loop. On success the file is deleted.
3. Failure: the file stays and its content becomes `attempts=N`. When `N >= max_attempts` the asset is logged and skipped.
4. Exhaustion: when every remaining file has reached `max_attempts`, a fetch runs. If it adds no new ids, the program quits; otherwise the new ids are processed.
5. Retry later: after a pass with retryable failures the process exits with code `1` instead of hammering the queue, so systemd can restart it later.

The queue only saves work. The `immich-tagger:version` marker decides what gets
processed, and the queue may be stale. Asset ids are validated before they are used as
file names, and non-id files (dotfiles, subdirectories) are ignored. Delete `.pending`
at any time to force a fresh fetch.

For systemd, keep the running marker in an ephemeral runtime directory so it cannot go
stale, but keep `.pending` on persistent storage. Both paths are `config.yaml` keys:

```ini
[Service]
WorkingDirectory=/opt/immich-tagger
RuntimeDirectory=immich-tagger
RuntimeDirectoryPreserve=no
Restart=on-failure
RestartSec=30
```

with `running_file: /run/immich-tagger/.running` in `/opt/immich-tagger/config.yaml`.

## Tag hygiene

Tags are normalized before use: lowercase, trimmed, collapsed whitespace, leading `#`
removed, `/` flattened to `-`, max 64 characters, deduplicated case-insensitively, max
10 from the model per asset (frame tags are added on top). Existing Immich tags are
matched case-insensitively, so the model returning `Dog` reuses the existing `dog` tag.

## What it changes in Immich

- Adds tags (visible in the UI).
- Fills empty descriptions (visible in the UI).
- Adds assets to albums when a frame sets `album`.
- Archives assets when a frame resolves `archive: true`.
- Moves assets to the trash when a frame resolves `delete: true`.
- Sets hidden key-value metadata `immich-tagger:version`.

Attaching a tag the asset already has, or filing it into an album it is already in, is
a no-op: the `duplicate` answers Immich gives for those are ignored, not counted as
errors.

It never removes tags, never overwrites a non-empty description unless
`overwrite_description: true`, and never permanently deletes an asset. A frame can only
move it to the trash, which Immich lets you restore.

## Running in Docker

A multi-stage `Dockerfile` builds a small `node:24-alpine` image, and GitHub Actions
([`.github/workflows/docker.yml`](../.github/workflows/docker.yml)) runs the test suite
and publishes it to the GitHub Container Registry as `ghcr.io/gfrison/immich-tagger`,
tagged `latest` (main branch), the release version (`v*` tags) and the commit SHA. The
package is public; pulling needs no login. If a package is ever private, log in once on
the host with a classic PAT carrying `read:packages`:
`echo $TOKEN | docker login ghcr.io -u gfrison --password-stdin`.

The container is one run of the program: it exits when the pass is done (`0` success,
`1` retryable failures). Schedule it from the host, pulling the image first.

The mounted folder is the working directory (`/data`): keep `config.yaml` there (or
pass another path as the single container argument), and it receives `.pending/`,
`.running` and `.tagger.lock`. A missing `prompts/tag-image.md` is seeded from the
image on first run and never overwritten. The folder must be writable by the image user
(uid 1000). Logs go to stdout (`docker logs`); set `LOG_FILE` (for example
`/data/tagger.log`) to append every line to a file as well.

`--network host` keeps `127.0.0.1` pointing at the host, which is what the default LLM
address expects. On a bridge network, set `LLM_BASE_URL` (and `IMMICH_URL` if needed)
to addresses reachable from the container.

The entrypoint takes a non-blocking `flock` in the data folder and removes a leftover
`.running` marker first, so two containers sharing the folder never run at once and a
killed run (docker kill, host crash) cannot block the next one. A blocked start logs one
line and exits `0`.

`docker stop` sends SIGTERM; the app removes the marker and exits `143`. Do not wrap the
run in a `Restart=on-failure` unit, because a stopped container would be restarted in a
loop.

## Speeding up tagging

Nearly all of the wall-clock time is the vision model, so start there. Each `LLM` log
line shows its duration plus the `in=`/`out=` token counts (when the server reports
usage), which tells you whether prefill (big `in`, from the image and prompt) or
generation (big `out`, from thinking or a long answer) dominates.

- **Turn thinking off.** For a "describe this photo in 20 words" task, reasoning tokens are pure overhead. Set `reasoning_effort: none` (the default), or `chat_template_kwargs: {enable_thinking: false}` for Qwen-style chat templates. To do it for every client, start llama-server with `--reasoning-budget 0` or `--reasoning-effort off`.
- **Keep the token budget small.** `llm_max_tokens` (default 300) is already generous for a short description plus a tag list. A thinking model with a small budget can spend it all on reasoning and return empty content, which the parser then rejects.
- **Send a smaller image.** `thumbnail_size: thumbnail` (the default) instead of `preview` cuts the vision tokens, and therefore the prefill time, sharply. On llama-server, `--image-min-tokens` does the same for dynamic-resolution models.
- **Shrink the prompt.** `tag_vocab_limit` (default 200) puts up to 200 existing tag names into every request. Set it to `0` if you do not need the model to reuse your vocabulary.
- **Parallelism.** `llm_concurrency` (default `1`) processes that many assets at once, one LLM request each. Start llama-server with `-np N` (N slots) and set `llm_concurrency` to the same N; throughput then scales close to linearly until the GPU is saturated. Each `LLM ...` log line carries its own duration, and the final `DONE` line reports the total elapsed time, so the effect is easy to measure.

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
