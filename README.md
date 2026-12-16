# immich-tagger

[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/gfrison/immich-tagger/badge)](https://securityscorecards.dev/viewer/?uri=github.com/gfrison/immich-tagger)
[![Dependabot](https://img.shields.io/badge/dependabot-enabled-brightgreen?style=flat)](https://github.com/gfrison/immich-tagger/pulls?q=is%3Apr+author%3Aapp%2Fdependabot)

immich-tagger walks your Immich library 
through a LLM of your choice for extracting 
tags and description and for classifying your 
photos according to your criteria. 
the [classification](docs/frames.md) is simple:
you give a brief description the photos should
match, to add them to an album, 
to add specific tag or
to archive them. in brief:

- picks up where it left off: after a crash, reboot or `docker stop`, the next run
  continues from the on-disk queue instead of starting over
- tags, created or reused, attached to the photo
- a one-sentence description for photos that have none
- optional frames that file photos into albums, archive them, or move them to the trash
- a hidden version marker, so no photo is processed twice

It never removes tags, and it
never overwrites a description you wrote unless you tell it to. It never deletes a
photo either. Point it at a model on your own network and the photos never leave that
network. It runs on plain `fetch` and built-in Node APIs; the `yaml` parser is the
only runtime dependency. There is no database and no queue service, just one process
and a folder of files.

## Requirements

- An Immich server and an API key (tested against the Immich 4 API)
- A vision-capable OpenAI-compatible LLM server; the default address is
  `http://127.0.0.1:8080`, and a local llama-server is the typical setup
- Node.js 20.3 or newer when running from source; for Docker you need nothing else

## Try it

### With Docker

The image is public and needs no login. The whole setup is one folder: put a config
file in it, point the container at it, and run.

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
keeps the library current. Logs go to stdout, so `docker logs` shows them, and the
folder holds `config.yaml` plus the program's state (work queue, lock file).
`--network host` keeps `127.0.0.1` pointed at the host, which the default LLM address
expects. The run exits `0` on success and `1` on retryable failures, so the next
scheduled one simply picks things up.

### From source

With Node.js 20.3 or newer:

```bash
git clone https://github.com/gfrison/immich-tagger.git
cd immich-tagger
npm install
npm run build
export HIMMICH_API_TOKEN="your-api-key"
# edit config.yaml: set immich_url, and llm_base_url if your model lives elsewhere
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
the API permissions your Immich key needs: [docs/configuration.md](docs/configuration.md).

## Frames

Frames are how you make the tagger do more than tag. Describe what each frame looks
like in plain language ("screen capture of an app, website, chat or user interface...")
and matching photos get tagged, filed into an album, archived, or moved to the trash.
Before you trust a frame with your library, score it against real photos with
`npm run eval:frames`; it only reads images and never writes to Immich. Reference:
[docs/frames.md](docs/frames.md).

## How it works

The program scans the timeline newest first and skips anything already stamped at the
current version. For the rest it sends the thumbnail plus a prompt to the model. The
answer has to be strict JSON, and the program writes nothing until it has validated
it: tags stay grounded in visible content and nothing gets invented. Then it writes
back the description, tags, album and archive decisions, and stamps the asset as done.
A crash, a reboot, a `docker stop` mid-run: the next run picks up where the last one
left off. Finished photos keep their stamp, and the rest wait in a queue on disk.
Full pipeline, resume behavior, systemd integration, tuning tips and the known
limitations: [docs/how-it-works.md](docs/how-it-works.md).

## Development

`npm test` compiles the project and runs the suite against fake Immich and LLM servers;
no external services needed. Requirements detail, the test inventory and the project
layout: [docs/development.md](docs/development.md).
