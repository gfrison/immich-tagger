# Frames

Frames are optional. List them under `frames:` in `config.yaml` and the model scores
every frame for every image, alongside the usual description and tags. Without the key
(or with an empty list) the prompt asks for an empty frames object and the rest works
as before.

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

The processing version is the top-level `tagger_version` key. It is written to every
processed asset as `immich-tagger:version` (the stored value is `{"version": N}`,
because Immich metadata values are JSON objects). An asset is processed when its stored
version is missing or lower than this value, and skipped when it is equal or higher.
Bump it after changing the prompt or the frames to reprocess the library; keep it the
same to skip work already done.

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

The model returns a confidence from 0 to 1 for every frame, and the tagger applies the
threshold. Every frame at or above its threshold matches, and the tags of all matches
are merged. For `album`, `archive` and `delete`, only frames that explicitly set the
field compete: the highest priority wins, and a tie goes to the frame listed first. A
resolved `delete: true` takes over: the asset goes to the trash and the run skips
album, archive, tag writes and the version marker.

To see how your frames score against real photos before applying anything, copy the
`frames:` list out of `config.yaml` into a standalone file (a mapping with a `frames:`
list, and optionally `version:`) and run the evaluation script:

```bash
npm run build
npm run eval:frames -- --frames my-frames.yaml --dir ~/Pictures --limit 20
```

It prints the frame scores, the resolved actions, tags and description for each image.
It only reads the images and calls the LLM; it writes nothing to Immich. Pass `--model`
or `--base-url` when the defaults do not fit.
