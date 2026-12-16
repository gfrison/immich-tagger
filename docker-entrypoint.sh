#!/bin/sh
# immich-tagger container entrypoint.
#
# The app guards against concurrent runs with a pid marker (.running). Inside a
# container that guard cannot tell a marker left by a killed run (docker kill,
# host crash, OOM) from its own PID 1, so the entrypoint prepares the data
# folder first:
#
#   1. Removes a leftover marker so it cannot block every future run.
#   2. Takes a non-blocking flock on .tagger.lock. The descriptor is inherited
#      by node (PID 1 after the exec at the end), so two containers sharing the
#      folder can never tag at the same time, and the kernel releases the lock
#      whatever kills the holder - a killed run cannot leave it behind.
#   3. Seeds the default prompt file when the folder does not provide one.
set -eu

# 1. Clear a stale running marker. RUNNING_FILE is honoured when it comes from
#    the environment; a custom path set only in config.yaml cannot be seen here.
rm -f /data/.running
if [ -n "${RUNNING_FILE:-}" ]; then
  rm -f "$RUNNING_FILE"
fi

# 2. Hold the folder lock for the lifetime of the run. A blocked start exits 0,
#    like the app's own "another run is active" path.
exec 9>/data/.tagger.lock
if ! flock -n 9; then
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) INFO  another run is active (lock /data/.tagger.lock is held); exiting"
  exit 0
fi

# 3. Seed the default prompt so a fresh folder works out of the box; an
#    existing file is never touched.
if [ ! -e /data/prompts/tag-image.md ]; then
  mkdir -p /data/prompts
  cp /app/prompts/tag-image.md /data/prompts/tag-image.md
fi

exec node /app/dist/src/index.js "$@"
