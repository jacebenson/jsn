#!/usr/bin/env python3
"""Produce every feature video: render -> upload (expiry 2100-01-01) -> DB row -> page check."""
import json
import os
import subprocess
import sys
import time
import urllib.request

BASE = os.environ.get(
    "JSN_VIDEO_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "work")
)
STATE = f"{BASE}/queue-state.json"

REMOTE = open(os.path.join(BASE, "set-video-remote.sh")).read()


def sh(cmd, timeout=1200):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)


def install_remote():
    script = "/tmp/jsn-set-video.sh"
    p = subprocess.run(["ssh", "-o", "BatchMode=yes", "chonky", f"cat > {script}"],
                       input=REMOTE, text=True, capture_output=True)
    if p.returncode != 0:
        raise RuntimeError(p.stderr[:300])
    sh(f"ssh -o BatchMode=yes chonky 'chmod +x {script}'")


def set_row(slug, url):
    out = sh(f"ssh -o BatchMode=yes chonky '/tmp/jsn-set-video.sh {slug} {url}'", timeout=300)
    if slug not in out.stdout:
        raise RuntimeError((out.stdout + out.stderr).strip()[:400])
    return out.stdout.strip().splitlines()[-1]


def page_ok(slug, share_url):
    key = share_url.split("/r/")[1]
    req = urllib.request.Request(
        f"https://jsn.jace.pro/features/{slug}/?cb={int(time.time())}",
        headers={"User-Agent": "Mozilla/5.0 (jsn-video-queue)"})
    for _ in range(6):
        body = urllib.request.urlopen(req, timeout=30).read().decode()
        if key in body and "<iframe" in body:
            return True
        time.sleep(5)
    return False


def main():
    specs = json.load(open(f"{BASE}/specs-all.json"))
    limit = int(sys.argv[1]) if len(sys.argv) > 1 else len(specs)
    start = int(sys.argv[2]) if len(sys.argv) > 2 else 0
    state = json.load(open(STATE)) if os.path.isfile(STATE) else {}
    install_remote()
    done = 0
    for spec in specs[start:]:
        if done >= limit:
            break
        slug = spec["slug"]
        prior = state.get(slug, {})
        if prior.get("share_url") and prior.get("page_ok"):
            continue
        if prior.get("share_url"):
            # already uploaded: adopt it into the page instead of re-rendering
            try:
                row = set_row(slug, prior["share_url"])
                ok = page_ok(slug, prior["share_url"])
                state[slug] = {**prior, "row": row, "page_ok": ok}
                state[slug].pop("error", None)
                json.dump(state, open(STATE, "w"), indent=1)
                print(f"[{slug}] adopted {prior['share_url']} page={ok}", flush=True)
            except Exception as exc:
                print(f"[{slug}] adopt failed {exc}", flush=True)
            done += 1
            continue
        os.makedirs(f"{BASE}/specs", exist_ok=True)
        path = f"{BASE}/specs/{slug}.json"
        json.dump(spec, open(path, "w"), indent=1)
        print(f"[{slug}] rendering", flush=True)
        run = sh(f"cd {BASE} && python3 make_feature.py {path}")
        if run.returncode != 0:
            state[slug] = {"error": (run.stdout + run.stderr)[-500:], "at": time.time()}
            json.dump(state, open(STATE, "w"), indent=1)
            print(f"[{slug}] FAILED {state[slug]['error'][-200:]}", flush=True)
            done += 1
            continue
        result = json.loads(run.stdout[run.stdout.index("{"):])
        try:
            row = set_row(slug, result["share_url"])
            ok = page_ok(slug, result["share_url"])
        except Exception as exc:
            state[slug] = {**result, "error": str(exc)[:400], "at": time.time()}
            json.dump(state, open(STATE, "w"), indent=1)
            print(f"[{slug}] DB/VERIFY FAILED {exc}", flush=True)
            done += 1
            continue
        state[slug] = {**result, "row": row, "page_ok": ok, "at": time.time()}
        json.dump(state, open(STATE, "w"), indent=1)
        print(f"[{slug}] {result['share_url']} expires={result['expires_at']} page={ok}", flush=True)
        done += 1


if __name__ == "__main__":
    main()
