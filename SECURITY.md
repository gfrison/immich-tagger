# Security policy

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository:
https://github.com/gfrison/immich-tagger/security/advisories/new

Please do not open a public issue for a vulnerability that is being
exploited or could be.

## What the program touches

- It holds your Immich API key for the duration of a run and sends image
  thumbnails plus a prompt to the configured LLM server. Both endpoints are
  yours: the LLM URL is configurable, and pointing it at a remote server
  sends your images off the machine.
- The security-relevant code paths are the HTTP client (`src/http.ts`), the
  config loader (`src/config.ts`) and the container entrypoint
  (`docker-entrypoint.sh`).
- The Docker image is published with a build provenance attestation. Verify
  it with `gh attestation verify` before running it.

## Supported versions

The latest commit on `main` and the `latest` Docker tag.
