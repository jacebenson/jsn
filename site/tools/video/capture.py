#!/usr/bin/env python3
"""Capture continuous scripted jsn terminal sessions as timed screen frames."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time

SCRATCH = "/home/jace/.hermes/cache/scratch/jsn-demo"
BASE = os.environ.get(
    "JSN_VIDEO_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "work")
)
SESS = "jsncapture"
COLS, ROWS = 110, 22

SGR = re.compile(r"\x1b\[([0-9;]*)m")
OSC = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
CTRL = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][A-Z0-9]|\x1b[=>]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
CLEAR = re.compile(r"\x1b\[[0-9;]*[A-HJKSTfhl]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")


def tmux(*args):
    return subprocess.run(["tmux", *args], capture_output=True, text=True)


def start(home):
    """Start a clean shell with a fixed prompt and wait until it is idle."""
    os.makedirs(home, exist_ok=True)
    tmux("kill-session", "-t", SESS)
    rc = f"{BASE}/jsnrc"
    subprocess.run([
        "tmux", "new-session", "-d", "-s", SESS, "-x", str(COLS), "-y", str(ROWS),
        f"HOME={home} JSN_NO_VERSION_CHECK=1 JSN_NO_SKILL_CHECK=1 TERM=xterm-256color "
        f"bash --rcfile {rc} -i",
    ], check=True)
    for _ in range(40):
        time.sleep(0.15)
        lines = ["".join(sp["t"] for sp in line).rstrip() for line in snap(pane())]
        if lines and lines[-1].strip().endswith("$"):
            break
    tmux("send-keys", "-t", SESS, "clear", "Enter")
    for _ in range(40):
        time.sleep(0.15)
        lines = ["".join(sp["t"] for sp in line).rstrip() for line in snap(pane())]
        if len(lines) == 1 and lines[0].strip().endswith("$"):
            return


def prompt_idle():
    """True when the last visible line is an empty prompt that is not changing."""
    lines = ["".join(sp["t"] for sp in line).rstrip() for line in snap(pane())]
    lines = [l for l in lines if l.strip()]
    if not lines or not lines[-1].strip().endswith("$"):
        return False
    time.sleep(0.15)
    again = ["".join(sp["t"] for sp in line).rstrip() for line in snap(pane())]
    again = [l for l in again if l.strip()]
    return bool(again) and again[-1] == lines[-1]


def wait_prompt(timeout=20.0):
    end = time.time() + timeout
    while time.time() < end:
        if prompt_idle():
            return True
        time.sleep(0.12)
    return False


def pane():
    return tmux("capture-pane", "-p", "-e", "-t", SESS).stdout


def snap(text):
    lines = []
    for raw in text.split("\n"):
        spans, cur, pos = [], {"fg": None, "bold": False, "dim": False}, 0
        raw = OSC.sub("", raw)
        for m in SGR.finditer(raw):
            chunk = raw[pos:m.start()]
            if chunk:
                spans.append({"t": chunk, **cur})
            pos = m.end()
            codes = [int(c) for c in m.group(1).split(";") if c != ""] or [0]
            i = 0
            while i < len(codes):
                c = codes[i]
                if c == 0:
                    cur = {"fg": None, "bold": False, "dim": False}
                elif c == 1:
                    cur["bold"] = True
                elif c == 2:
                    cur["dim"] = True
                elif c == 22:
                    cur["bold"] = cur["dim"] = False
                elif 30 <= c <= 37:
                    cur["fg"] = f"c{c - 30}"
                elif 90 <= c <= 97:
                    cur["fg"] = f"b{c - 90}"
                elif c == 39:
                    cur["fg"] = None
                elif c in (38, 48):
                    if i + 2 < len(codes) and codes[i + 1] == 5:
                        i += 2
                    elif i + 4 < len(codes) and codes[i + 1] == 2:
                        i += 4
                i += 1
        chunk = raw[pos:]
        if chunk:
            spans.append({"t": chunk, **cur})
        cleaned = []
        for span in spans:
            text = CTRL.sub("", span["t"])
            if text:
                cleaned.append({**span, "t": text})
        lines.append(cleaned)
    while lines and not lines[-1]:
        lines.pop()
    return lines


class Recorder(threading.Thread):
    def __init__(self):
        super().__init__(daemon=True)
        self.frames, self.stop_flag, self.t0 = [], False, None

    def run(self):
        self.t0 = time.time()
        last = None
        while not self.stop_flag:
            text = pane()
            clean = CLEAR.sub("", SGR.sub("", text)).rstrip()
            digest = hashlib.sha256(clean.encode()).hexdigest()
            if digest != last:
                last = digest
                self.frames.append({"t": round(time.time() - self.t0, 3), "screen": snap(text)})
            time.sleep(0.06)

    def mark(self):
        return round(time.time() - self.t0, 3)


def type_text(text, delay=0.055):
    for ch in text:
        tmux("send-keys", "-t", SESS, "-l", ch)
        time.sleep(delay)


def key(name, pause=0.0):
    tmux("send-keys", "-t", SESS, name)
    time.sleep(pause)


def run(name, home, steps, tail_hold=1.4):
    start(home)
    rec = Recorder()
    rec.start()
    time.sleep(0.3)
    markers = {}
    for step in steps:
        kind = step[0]
        if kind == "type":
            type_text(step[1], step[2] if len(step) > 2 else 0.055)
        elif kind == "key":
            key(step[1], step[2] if len(step) > 2 else 0.35)
        elif kind == "wait":
            time.sleep(step[1])
        elif kind == "label":
            markers[step[1]] = rec.mark()
    time.sleep(tail_hold)
    rec.stop_flag = True
    rec.join(timeout=3)
    out = f"{BASE}/beats/{name}.json"
    os.makedirs(os.path.dirname(out), exist_ok=True)
    spec = {"name": name, "duration": rec.frames[-1]["t"], "markers": markers, "frames": rec.frames}
    json.dump(spec, open(out, "w"))
    print(f"{name}: {len(rec.frames)} frames, {spec['duration']:.1f}s, markers={markers}")
    tmux("kill-session", "-t", SESS)


if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "all"
    empty = f"{SCRATCH}/home-empty"
    seeded = f"{SCRATCH}/home-seeded"
    shutil.rmtree(empty, ignore_errors=True)
    os.makedirs(empty)

    wizard = [
        ("wait", 0.5),
        ("type", "jsn setup", 0.11), ("key", "Enter", 2.4),
        ("type", "acme-demo", 0.10), ("key", "Enter", 1.6),
        ("label", "instance"),
        ("key", "Enter", 1.7),
        ("label", "profile"),
        ("key", "Down", 0.6), ("key", "Down", 0.9), ("key", "Enter", 1.7),
        ("label", "auth"),
        ("type", "demo.user", 0.09), ("key", "Enter", 1.2),
        ("label", "user"),
        ("type", "demo-password", 0.07), ("key", "Enter", 1.3),
        ("label", "password"),
        ("key", "y", 0.9), ("key", "Enter", 1.3),
        ("label", "readonly"),
        ("key", "Enter", 1.3),
        ("label", "deletes"),
        ("key", "Enter", 1.6),
        ("label", "counts"),
    ]

    later = [
        ("wait", 0.5),
        ("type", "jsn auth modify acme-demo", 0.08), ("key", "Enter", 2.8),
        ("label", "modify"),
        ("key", "Down", 1.0), ("key", "Down", 1.0), ("key", "Up", 1.2),
        ("label", "toggles"),
        ("key", "Escape", 1.2),
        ("label", "exit"),
        ("type", "jsn setup", 0.11), ("key", "Enter", 2.2),
        ("label", "menu"),
    ]

    if which in ("all", "wizard"):
        run("wizard", empty, wizard, 1.6)
    if which in ("all", "later"):
        run("later", seeded, later, 1.8)
