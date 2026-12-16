# immich-tagger

A small Node CLI that keeps your Immich library described and sorted on its own. It
walks new photos by ingestion date, shows each one to a vision model you pick, and
writes the answer back to Immich:

- tags, created or reused, attached to the photo
- a one-sentence description for photos that have none
- optional frames that file photos into albums, archive them, or move them to the trash
- a hidden version marker, so nothing is processed twice

It is made for a home server you do not want to babysit. It never removes tags, never
overwrites a description you wrote (unless you ask it to), and never deletes a photo:
the worst a frame can do is move it to the trash, which Immich restores. Run it against
a model on your own network and the photos never leave it. The footprint is one process
and one folder: plain Node `fetch`, a single YAML dependency, and a `config.yaml` you
can read in one sitting.

## Requirements

- An Immich server and an API key (tested against the Immich 4 API)
- A vision-capable OpenAI-compatible LLM server; the default address is
  `http://127.0.0.1:8080`, and a local llama-server is the typical setup
- Node.js 20.3 or newer when running from source; for Docker you need nothing else

## Try it

The Docker image is public and needs no login. The whole setup is one folder: drop a
config file in it, point the container at it, and run.

```bash
mkdir -p /srv/immich-tagger
cd /srv/immich-tagger
curl -fLO https://raw.githubusercontent.com/gfrison/immich-tagger/main/config.yaml
# edit config.yaml: set immich_url, and llm_base_url if your model lives elsewhere
echo "HIMMICH_API_TOKEN=your-api-key" > tagger.env

docker pull ghcr.io/gfrison/immich-tagger
docker run --rm --network host \
  --env-file /srv/immich-tagger/tagger.env \
  -v /srv/immich-tagger:/data \
  ghcr.io/gfrison/immich-tagger
```

Each run processes what is new and exits; put it in cron or a systemd timer and it
keeps the library current. Logs go to stdout (`docker logs`), and the folder holds
`config.yaml` plus the program's state (work queue, lock file). `--network host` makes
`127.0.0.1` point at the host, which is what the default LLM address expects. Exit
codes: `0` success, `1` retryable failures, so the next scheduled run picks things up.

From source:

```bash
npm install
npm run build
export HIMMICH_API_TOKEN="your-api-key"
npm start
```

`npm start` reads a `.env` file from the project directory when one exists, and
variables already exported in the shell take precedence. To see what the model would do
without writing anything, set `dry_run: true` in `config.yaml`.

## Configuration

Every setting lives in `config.yaml` in the working directory, or in whatever file you
pass as the program's single argument. The API key comes from the environment, and any
scalar setting can be overridden with an uppercase environment variable
(`llm_base_url` becomes `LLM_BASE_URL`). The `config.yaml` in this repository is fully
commented and a good starting point. The full key reference, the environment rules, and
the API permissions your Immich key needs:
[docs/configuration.md](docs/configuration.md).

## Frames

Frames are how you make the tagger do more than tag. Describe what each frame looks
like in plain language ("screen capture of an app, website, chat or user interface...")
and matching photos get tagged, filed into an album, archived, or moved to the trash.
Before you trust a frame with your library, score it against real photos with
`npm run eval:frames`; it only reads images and never writes to Immich. Reference:
[docs/frames.md](docs/frames.md).

## How it works

The program scans the timeline newest first, skips anything already stamped at the
current version, and sends each new thumbnail plus a prompt to the model. The answer is
validated as strict JSON, with tags grounded in visible content and nothing invented,
then the description, tags, album and archive decisions are written back and the asset
is stamped as done. A work queue on disk survives restarts and counts failures per
asset, so a restart resumes where it stopped instead of starting over. Full pipeline,
resume behavior, systemd integration, tuning tips and the known limitations:
[docs/how-it-works.md](docs/how-it-works.md).

## Development

`npm test` compiles the project and runs the suite against fake Immich and LLM servers;
no external services needed. Requirements detail, the test inventory and the project
layout: [docs/development.md](docs/development.md).
