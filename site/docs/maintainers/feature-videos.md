---
title: Feature walkthrough videos
owner: jace
last_verified: 2026-12-06
status: verified
---

# Feature walkthrough videos

Every feature page carries a short screencast of the CLI doing real work. This
page is the standard, the renderer contract, and the pipeline. The tooling lives
in [`site/tools/video/`](../../tools/video/).

## What a video has to be

- 15–40 seconds, 1920x1080, 30 fps, narrated end to end.
- Rendered on the shared terminal card: full-bleed dark terminal, per-feature
  title, the feature page URL, jsn footer. No window chrome.
- **Real work, not help text.** Every beat runs an actual command against a live
  PDI and shows the real output. `--help` output is not a beat.
- **Proof beats.** If a beat mutates data, the video shows the before state, the
  action, and the after state — the created record listed, the deleted record
  gone, the changed field changed.
- **One sentence of narration per beat.** What the command does and why it
  matters. No invented claims, no marketing.
- Uploaded to JoomDeck in collection `jsn`, `expires_at` pinned to `2100-01-01`
  and asserted from the PATCH response, then embedded on the page via
  `feature_videos`.

## Reject and redo when

- A viewer who has never used jsn cannot tell what the command does.
- Any frame is clipped, wrapped mid-word, or carries escape-sequence artifacts.
- A beat is a flag listing.
- The video repeats what the page prose already says without showing it.

## Brand contract

Defined in [`render.py`](../../tools/video/render.py) and deliberately boring to
change:

| Token | Value |
|---|---|
| Frame | 1920×1080, 30 fps, `yuv420p` |
| Page background | `#0B1611` |
| Terminal background | `#102019` |
| Card / cursor block | `#1A2E25` |
| Body text | `#F0F6EB` |
| Muted text | `#A8BFAE` |
| Accent (lime) | `#D6EE9C` |
| Rule | `#2E4657` (46, 72, 57) |
| Fonts | DejaVu Sans Mono 28 px body, 42 px line height; DejaVu Sans Bold 40 px brand |
| Terminal box | origin 56,60 |
| Narration voice | `af_heart` |

Text is cleaned before painting: emoji stripped, `✔`→`✓`, `❯`→`›`, `⏎`→`Enter`,
`↑↓`→`Up/Down`. That cleanup is why frames do not show escape artifacts — do not
remove it.

## Spec format

One JSON file per feature in `specs/`, named for the page slug:

```json
{
  "slug": "servicenow-cli-query-records",
  "header": "QUERY RECORDS",
  "title": "jsn · Query records — walkthrough (v2)",
  "description": "One paragraph: what the video shows and against what.",
  "beats": [
    {
      "cmd": "jsn records list --table incident --limit 4 -c number,short_description,priority --format styled",
      "hold": 8.0,
      "vo": "Seventy two incidents in this instance. One command lists four, with only the columns you asked for."
    }
  ]
}
```

- `cmd` is run by the capture harness in a real terminal; `hold` is how long the
  output stays on screen; `vo` is the one-sentence narration.
- Three beats is the normal shape: show, narrow, then script output.

## Pipeline

```sh
export JSN_VIDEO_DIR=~/workspace/.worktrees/jsn/video-work
python3 site/tools/video/make_feature.py specs/<slug>.json
```

Stages, in order:

1. **capture.py** drives a real PTY, records the terminal screen with timing, and
   writes `beats/<name>.json` frame data.
2. **render.py** paints those frames onto the 1920×1080 brand card at 30 fps.
3. **make_feature.py** synthesises narration per beat through the local TTS
   worker (`~/.local/lib/gpu-worker/hermes_tts.py`, voice `af_heart`), muxes each
   segment with `ffmpeg` (libx264 CRF 19, AAC 192k, faststart), concatenates in
   order, and writes an SRT.
4. **joomdeck-upload.py** uploads the MP4 and SRT. Token comes from
   `JOOMDECK_AGENT_TOKEN` or `--token-file`; never commit it.
5. **queue.py** walks `site/config/features.json` and reports which pages still
   have no video.

## Known traps

- Segment duration is driven by narration length, clamped to 0.62–1.45× the
  capture span. If the VO is much shorter than the capture, the beat feels
  static; if much longer, frames get stretched.
- SRT cues are wrapped at 44 characters by proportional character count. A cue
  that overflows reads as a wall on mobile.
- TTS is retried four times with backoff because the GPU worker drops requests
  when the model is reloading. A silent failure here produces a video with no
  audio, so the run asserts the WAV is non-empty.
- Capture against a PDI mutates real records. Use the sandbox instance and let
  the proof beat undo or show the cleanup.
