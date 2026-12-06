#!/usr/bin/env python3
"""Render captured jsn terminal frames into 1920x1080 screencast segments."""
import json
import os
import re
import sys

from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
FPS = 30
PAGE = (11, 22, 17)
BACK = (16, 32, 25)
CARD = (26, 46, 37)
TEXT = (240, 246, 235)
MUTED = (168, 191, 174)
LIME = (214, 238, 156)
DIM = (128, 152, 136)
RULE = (46, 72, 57)

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
FONT_B = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"
SANS_B = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"

SIZE = 28
LINE = 42
X0, Y0 = 56, 60
TITLE = "jsn / FEATURE"
SUBTITLE = ""

PAL = {
    "c0": (26, 46, 37), "c1": (232, 148, 132), "c2": (176, 208, 132), "c3": (230, 206, 142),
    "c4": (150, 190, 222), "c5": (206, 174, 222), "c6": (164, 214, 210), "c7": (240, 246, 235),
    "b0": (76, 100, 86), "b1": (245, 172, 158), "b2": (216, 240, 160), "b3": (244, 224, 162),
    "b4": (176, 208, 234), "b5": (224, 198, 234), "b6": (188, 230, 226), "b7": (255, 255, 255),
}
EMOJI = re.compile("[\U0001F300-\U0001FAFF\U00002600-\U00002712\U00002715-\U000027BF\U0001F000-\U0001F2FF\uFE0F\u2b50\u274c]")
SWAP = {"\u2714": "\u2713", "\u276f": "\u203a", "\u23ce": "Enter", "\u2191\u2193": "Up/Down",
        "\u26a1": "", "\U0001F512": "", "\U0001F522": "", "\u2022": "\u00b7"}


def clean_text(s):
    for k, v in SWAP.items():
        s = s.replace(k, v)
    return EMOJI.sub("", s)


class Screen:
    """A 1920x1080 terminal card with chrome, per-feature title and footer."""

    def __init__(self):
        self.font = ImageFont.truetype(FONT, SIZE)
        self.bold = ImageFont.truetype(FONT_B, SIZE)
        self.brand = ImageFont.truetype(SANS_B, 40)
        self.tag = ImageFont.truetype(SANS, 23)
        self.small = ImageFont.truetype(FONT, 19)
        self.chrome()

    def chrome(self):
        """Full-bleed terminal: no window chrome, nothing but text."""
        img = Image.new("RGB", (W, H), BACK)
        self.img = img
        self.draw = ImageDraw.Draw(img)

    def paint(self, rows, cursor=True, t=0.0):
        self.chrome()
        d = self.draw
        y = Y0
        last_end = None
        for row in rows:
            x = X0
            if not "".join(clean_text(s["t"]) for s in row).strip():
                y += LINE
                continue
            for span in row:
                txt = clean_text(span["t"])
                if not txt:
                    continue
                fg = PAL.get(span["fg"] or "", TEXT)
                if span.get("dim"):
                    fg = DIM
                font = self.bold if span.get("bold") else self.font
                if x == X0 and txt.startswith("$ "):
                    d.text((x, y), "$", font=font, fill=LIME)
                    x += d.textlength("$", font=font)
                    d.text((x, y), txt[1:], font=font, fill=(250, 253, 246))
                    x += d.textlength(txt[1:], font=font)
                else:
                    d.text((x, y), txt, font=font, fill=fg)
                    x += d.textlength(txt, font=font)
            last_end = (x, y)
            y += LINE
        if cursor and last_end and (t % 1.06) < 0.62:
            cx, cy = last_end
            d.rectangle([cx + 2, cy + 5, cx + 15, cy + SIZE + 3], fill=LIME)
        return self.img


SCREEN = None


def segment(beat_path, seconds, out_dir, t_from=None, t_to=None):
    """Render a time slice of the capture, rescaled to `seconds`."""
    global SCREEN
    data = json.load(open(beat_path))
    frames = data["frames"]
    start = t_from if t_from is not None else 0.0
    end = t_to if t_to is not None else data["duration"]
    picked = [f for f in frames if start <= f["t"] <= end]
    if not picked:
        picked = [frames[-1]]
    span = max(end - start, 0.1)
    scale = seconds / span
    os.makedirs(out_dir, exist_ok=True)
    total = int(round(seconds * FPS))
    if SCREEN is None:
        SCREEN = Screen()
    times = [(f["t"] - start) * scale for f in picked]
    idx = 0
    for n in range(total):
        t = n / FPS
        while idx + 1 < len(picked) and times[idx + 1] <= t:
            idx += 1
        SCREEN.paint(picked[idx]["screen"], cursor=True, t=t).save(os.path.join(out_dir, f"{n:05d}.png"))
    return total


if __name__ == "__main__":
    beat, seconds, out_dir = sys.argv[1], float(sys.argv[2]), sys.argv[3]
    t_from = float(sys.argv[4]) if len(sys.argv) > 4 else None
    t_to = float(sys.argv[5]) if len(sys.argv) > 5 else None
    n = segment(beat, seconds, out_dir, t_from, t_to)
    print(f"{beat} -> {n} frames at {out_dir}")
