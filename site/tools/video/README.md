# Video pipeline

Tooling behind the feature walkthrough standard in
[`site/docs/maintainers/feature-videos.md`](../../docs/maintainers/feature-videos.md).

| File | Job |
|---|---|
| `capture.py` | Drives a real PTY, records terminal frames with timing |
| `render.py` | Paints frames onto the 1920×1080 brand card |
| `make_feature.py` | Spec → capture → narrate → render → mux → SRT |
| `joomdeck-upload.py` | Uploads MP4 + SRT to JoomDeck |
| `queue.py` | Reports feature pages that still have no video |

Working files land in `JSN_VIDEO_DIR` (default `site/tools/video/work/`, which is
git-ignored): `beats/`, `frames/`, `segments/`, `specs/`, `vo/`.

## Requirements

`python3` with `Pillow`, `ffmpeg` and `ffprobe` on `PATH`, and the local TTS
worker at `~/.local/lib/gpu-worker/hermes_tts.py` for narration. Capture needs a
live ServiceNow instance and a `jsn` profile pointing at it.

```sh
export JSN_VIDEO_DIR=~/workspace/.worktrees/jsn/video-work
python3 site/tools/video/make_feature.py specs/<slug>.json
```

The JoomDeck token comes from `JOOMDECK_AGENT_TOKEN` or `--token-file`. Never
commit it, and never place it under this directory.
