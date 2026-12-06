#!/usr/bin/env python3
"""Produce one jsn feature walkthrough: capture -> narrate -> render -> upload.

Usage: python3 make_feature.py specs/<slug>.json
Spec: {"slug","title","description","beats":[{"cmd","hold","vo","delay"}]}
"""
import importlib.util
import json
import os
import re
import subprocess
import sys
import time

BASE = os.environ.get(
    "JSN_VIDEO_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "work")
)
TTS = "/home/jace/.local/lib/gpu-worker/hermes_tts.py"
VOICE = "af_heart"
FPS = 30
MIN_TOTAL = 15.0
TTS_TEXT_LIMIT = 900

spec_mod = importlib.util.spec_from_file_location("cap", f"{BASE}/capture.py")
cap = importlib.util.module_from_spec(spec_mod)
spec_mod.loader.exec_module(cap)

render_mod = importlib.util.spec_from_file_location("render", f"{BASE}/render.py")
render = importlib.util.module_from_spec(render_mod)
render_mod.loader.exec_module(render)


def run(cmd, **kw):
    return subprocess.run(cmd, check=True, **kw)


def dur(path):
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                 "-of", "csv=p=0", path], capture_output=True, text=True).stdout.strip())


def say(text, out):
    """Narrate one line, retrying transient TTS worker failures."""
    tmp = out + ".txt"
    open(tmp, "w").write(text)
    for stale in (out, out.replace(".wav", ".ogg")):
        if os.path.isfile(stale):
            os.remove(stale)
    last = ""
    for attempt in range(4):
        proc = subprocess.run(["/usr/bin/python3", TTS, "--input", tmp, "--output", out,
                               "--voice", VOICE], capture_output=True, text=True)
        if proc.returncode == 0 and os.path.isfile(out) and os.path.getsize(out) > 0:
            return dur(out)
        last = ((proc.stdout or "") + (proc.stderr or "")).strip()[:300]
        time.sleep(2 + attempt * 2)
    raise RuntimeError(f"TTS failed for {os.path.basename(out)}: {last}")


def run_hook(cmd):
    out = subprocess.run(["bash", "-lc", cmd], capture_output=True, text=True,
                         env={**os.environ, "HOME": "/home/jace",
                              "JSN_NO_VERSION_CHECK": "1", "JSN_NO_SKILL_CHECK": "1"})
    return (out.stdout or "") + (out.stderr or "")


def prepare(spec):
    """Run setup commands and resolve {{placeholders}} from their output."""
    text = "\n".join(run_hook(c) for c in spec.get("pre", []))
    values = {"number": re.search(r"INC\d+", text).group(0) if re.search(r"INC\d+", text) else "",
              "sys_id": re.search(r"\b[0-9a-f]{32}\b", text).group(0) if re.search(r"\b[0-9a-f]{32}\b", text) else ""}
    for beat in spec["beats"]:
        for key, value in values.items():
            if value:
                beat["cmd"] = beat["cmd"].replace("{{%s}}" % key, value)
    return spec


def capture(spec):
    cap.start("/home/jace")
    rec = cap.Recorder()
    rec.start()
    time.sleep(0.4)
    beats = []
    for beat in spec["beats"]:
        cap.wait_prompt()
        cap.type_text(beat["cmd"], beat.get("delay", 0.05))
        cap.key("Enter", 0.4)
        for extra in beat.get("keys", []):
            time.sleep(1.4)
            cap.key(extra, 0.4)
        time.sleep(beat.get("hold", 3.0))
        beats.append({"cmd": beat["cmd"], "vo": beat["vo"], "end": rec.mark()})
    time.sleep(0.8)
    end_time = rec.mark()
    rec.stop_flag = True
    rec.join(timeout=3)
    cap.tmux("kill-session", "-t", cap.SESS)
    path = f"{BASE}/beats/{spec['slug']}.json"
    frame_ends = {round(b["end"], 3) for b in beats}
    json.dump({"name": spec["slug"], "frames": rec.frames, "duration": end_time},
              open(path, "w"))
    if not rec.frames or len(rec.frames) < len(beats):
        raise RuntimeError(f"capture produced too few frames ({len(rec.frames)}) for {len(beats)} beats")
    if end_time < beats[-1]["end"]:
        raise RuntimeError("capture stopped before the last beat finished")
    corpus = " ".join("".join(s["t"] for line in f["screen"] for s in line) for f in rec.frames)
    for beat in beats:
        probe = beat["cmd"].split()[0:2]
        needle = " ".join(probe)
        if needle and needle not in corpus:
            raise RuntimeError(f"command was never typed on screen: {needle}")
    return path, beats


def assemble(spec, beat_path, beats):
    slug = spec["slug"]
    seg_dir = f"{BASE}/features/{slug}"
    os.makedirs(seg_dir, exist_ok=True)
    srt, t0, segs = [], 0.0, []
    # Narration first, then a plan that guarantees the 15s floor without
    # stretching any single beat past what its footage can carry.
    plan, prev = [], 0.0
    for i, beat in enumerate(beats, 1):
        vo_len = say(beat["vo"], f"{seg_dir}/vo{i}.wav")
        span = max(beat["end"] - prev, 0.6)
        plan.append({"vo": vo_len, "span": span,
                     "target": min(max(vo_len + 0.6, span * 0.62), span * 1.45)})
        prev = beat["end"]
    total = sum(p["target"] for p in plan)
    if total < MIN_TOTAL:
        factor = min(MIN_TOTAL / total, 1.45)
        for p in plan:
            p["target"] = min(p["target"] * factor, p["span"] * 1.45)
    prev = 0.0
    for i, beat in enumerate(beats, 1):
        vo = f"{seg_dir}/vo{i}.wav"
        vo_len = plan[i - 1]["vo"]
        span = plan[i - 1]["span"]
        target = round(plan[i - 1]["target"], 3)
        frames = f"{seg_dir}/frames{i}"
        if not os.path.isdir(frames) or abs(len(os.listdir(frames)) - round(target * FPS)) > 2:
            render.segment(beat_path, target, frames, prev, beat["end"])
        seg = f"{seg_dir}/seg{i}.mp4"
        run(["ffmpeg", "-y", "-v", "error", "-framerate", str(FPS), "-i", f"{frames}/%05d.png",
             "-i", vo, "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=stereo,apad[a]",
             "-map", "0:v", "-map", "[a]", "-t", str(target),
             "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "192k", seg])
        real = dur(seg)
        srt.extend(build_cues(beat["vo"], t0, real))
        t0 += real
        segs.append(seg)
        prev = beat["end"]
        print(f"  beat{i}: capture {span:.2f}s -> {real:.2f}s (vo {vo_len:.2f}s)", flush=True)

    listing = f"{seg_dir}/list.txt"
    open(listing, "w").write("".join(f"file '{p}'\n" for p in segs))
    out = f"{BASE}/features/{slug}.mp4"
    run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", listing,
         "-c", "copy", "-movflags", "+faststart", out])
    srt_path = f"{BASE}/features/{slug}.srt"
    with open(srt_path, "w") as fh:
        for n, (a, b, text) in enumerate(srt, 1):
            fh.write(f"{n}\n{srt_time(a)} --> {srt_time(b)}\n{text}\n\n")
    return out, srt_path


def srt_time(t):
    h, m = int(t // 3600), int((t % 3600) // 60)
    return f"{h:02d}:{m:02d}:{t % 60:06.3f}".replace(".", ",")


def build_cues(text, start, length, max_chars=44):
    words, chunks, cur = text.split(), [], ""
    for w in words:
        cand = (cur + " " + w).strip()
        if len(cand) > max_chars and cur:
            chunks.append(cur)
            cur = w
        else:
            cur = cand
    if cur:
        chunks.append(cur)
    total, t, out = sum(len(c) for c in chunks), start, []
    for c in chunks:
        span = length * len(c) / total
        out.append((t, t + span, c))
        t += span
    return out


def set_expiry(recording_id, expires_at="2100-01-01"):
    """Paid plan has no retention ceiling; pin the expiry explicitly."""
    import urllib.request
    token = open(f"{BASE}/.joomdeck-agent-token").read().strip()
    body = json.dumps({"expires_at": expires_at}).encode()
    req = urllib.request.Request(f"https://joomdeck.com/api/v1/recordings/{recording_id}",
                                 data=body, method="PATCH",
                                 headers={"Authorization": "Bearer " + token,
                                          "Accept": "application/json",
                                          "Content-Type": "application/json",
                                          "User-Agent": "joomdeck-upload/1.0"})
    with urllib.request.urlopen(req, timeout=60) as response:
        payload = json.load(response)
    if not payload.get("expires_at", "").startswith(expires_at):
        raise RuntimeError(f"expiry not applied: {payload.get('expires_at')}")
    return payload["expires_at"]


def upload(spec, video, srt):
    out = subprocess.run(["python3", f"{BASE}/joomdeck-upload.py", video,
                          "--token-file", f"{BASE}/.joomdeck-agent-token",
                          "--title", spec["title"],
                          "--description", spec["description"],
                          "--captions", srt,
                          "--collection", "jsn",
                          "--format", "feature-walkthrough",
                          "--revision", "v1-source"],
                         capture_output=True, text=True)
    if out.returncode != 0:
        raise RuntimeError((out.stderr or out.stdout)[:500])
    result = json.loads(out.stdout)
    result["expires_at"] = set_expiry(result["id"])
    return result


def assert_clean(beat_path):
    """No terminal escape remnants may reach a rendered frame."""
    import re
    data = json.load(open(beat_path))
    bad = re.compile(r"8;;|\[\]8|\x1b|\u001b|\[\d{1,3}(;\d+)*m")
    for frame in data["frames"]:
        for line in frame["screen"]:
            text = "".join(span["t"] for span in line)
            if bad.search(text):
                raise SystemExit(f"escape artifact at t={frame['t']}: {text[:120]}")


def main():
    spec = json.load(open(sys.argv[1]))
    render.TITLE = "jsn / " + spec.get("header", spec["slug"].replace("-", " ").upper())
    render.SUBTITLE = f"jsn.jace.pro/features/{spec['slug']}"
    spec = prepare(spec)
    print(f"[{spec['slug']}] capturing", flush=True)
    beat_path, beats = capture(spec)
    assert_clean(beat_path)
    print(f"[{spec['slug']}] assembling", flush=True)
    video, srt = assemble(spec, beat_path, beats)
    print(f"[{spec['slug']}] {video} {dur(video):.1f}s", flush=True)
    for cleanup in spec.get("post", []):
        run_hook(cleanup)
    result = upload(spec, video, srt)
    print(json.dumps({"slug": spec["slug"], "share_url": result["share_url"],
                      "id": result["id"], "duration": result["duration_seconds"],
                      "sha256": result["source_sha256"], "expires_at": result["expires_at"]}, indent=2))


if __name__ == "__main__":
    main()
