# Configuration

Every setting lives in `config.yaml`: by default in the working directory under that
name, or in whatever path you pass as the program's single argument
(`node dist/src/index.js /path/to/tagger.yaml`). A missing file is a fatal error; an
empty file is valid and takes every default, except `immich_url`, which stays required.
Keys are flat and snake_case, and an unknown key is rejected with the list of allowed
ones. This repository ships a fully commented `config.yaml`; copy it to your working
directory and trim it to taste.

## Environment variables

The Immich API key is the one required setting from the environment; `LOG_FILE` is the
only other variable the program reads directly:

| Variable | Description |
| --- | --- |
| `HIMMICH_API_TOKEN` | **required** Immich API key. `IMMICH_API_TOKEN` is accepted as a fallback. |
| `LOG_FILE` | Optional. Appends every log line to this file as well; stdout stays the primary log. Not a `config.yaml` key. |

Every scalar root property of `config.yaml` can also be overridden with an environment
variable named after the uppercased key: `immich_url` → `IMMICH_URL`,
`llm_base_url` → `LLM_BASE_URL`, `dry_run` → `DRY_RUN`, and so on. The environment wins
over the file. Booleans accept `true`/`false` (case-insensitive), numbers must be valid
integers or floats, and a malformed value is a startup error naming the variable.
Structured properties (`frames`, `asset_types`, `chat_template_kwargs`) are file-only.
Every other environment variable is ignored, including the former `HIMMICH_HOME` and
`FRAMES_FILE`.

## config.yaml keys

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
| `frames` | `[]` | Frames scored by the model for every image. See [Frames](frames.md). |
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

Immich scopes API keys. This tool needs the following, and stops with a clear message
on the first `403` if one is missing:

| Permission | Used for |
| --- | --- |
| `asset.read` | timeline buckets, asset lookup, version-marker lookup |
| `asset.view` | downloading the thumbnail that is sent to the model |
| `asset.update` | writing the description, the version marker and archiving |
| `tag.read`, `tag.create`, `tag.asset` | reading the vocabulary, creating missing tags, attaching them |
| `map.search` | optional: reverse geocoding when EXIF carries no place names |
| `album.read`, `album.create`, `albumAsset.create` | only when a frame sets `album` |
| `asset.delete` | only when a frame sets `delete: true` |

At startup the tool reads `GET /api-keys/me` and warns about anything missing. The
album and delete scopes are only checked when your frames use those actions. A key with
the single `all` permission also works.

## The prompt file

`prompts/tag-image.md` defines the JSON contract and the grounding rules. The program
fills three optional blocks at request time:

- the frames from `config.yaml`, injected at `{{FRAMES_BLOCK}}` (the block is removed
  when no frames are configured),
- the existing Immich tag vocabulary (capped by `tag_vocab_limit`),
- location context when GPS data is available.

Edit the file freely; keep the JSON schema intact so the parser can read the response.
