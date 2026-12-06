---
title: Feature video brand
---

Source-only brand standard for the short walkthrough videos embedded on feature
pages. Not published as a site route. This document records the look, voice and
quality bar; it does not ship a renderer or upload tooling, and nothing here
authorises generating, uploading or publishing a video.

## What a walkthrough is

A 15–40 second screencast of the CLI doing real work, one per feature page, shown
at 1920x1080 and 30 fps. A viewer who has never used jsn should be able to say
what the command does after watching it once.

## Voice

- **Real work, not help text.** Every beat runs an actual command against a live
  PDI and shows its real output. `--help` output is not a beat.
- **One sentence per beat.** Say what the command does and why it matters. No
  invented claims, no marketing, no adjectives that the screen does not show.
- **Proof beats.** When a beat mutates data, show the before state, the action and
  the after state: the created record listed, the deleted record gone, the changed
  field changed.
- **Do not narrate the prose.** If the page already says it, the video shows it
  instead of repeating it.

## Composition

- Full-bleed dark terminal card. No window chrome, no desktop background, no
  browser furniture.
- Top of the card: per-feature title. Bottom of the card: the feature page URL
  and the jsn name as the footer mark. There is no separate logo image; the
  footer wordmark is the only branding on a frame.
- The terminal box sits at origin 56,60, leaving deliberate dark margin on all
  four sides so text never touches an edge.
- No clipped lines and no mid-word wrapping. One long command line is a reason to
  redesign the beat, not to shrink the type.

## Typography

| Element | Face | Size / leading |
| --- | --- | --- |
| Terminal body | DejaVu Sans Mono | 28 px, 42 px line height |
| Brand / title | DejaVu Sans Bold | 40 px |

Monospace body is what makes column-aligned CLI output read as real output. Do not
substitute a proportional face or a different mono face.

## Colour

| Token | Value |
| --- | --- |
| Page background | `#0B1611` |
| Terminal background | `#102019` |
| Card / cursor block | `#1A2E25` |
| Body text | `#F0F6EB` |
| Muted text | `#A8BFAE` |
| Accent (lime) | `#D6EE9C` |
| Rule | `#2E4657` (46, 72, 57) |

The lime accent is for a single emphasis per frame — a cursor block, a changed
value. It is not a background and not a body colour. Keep every frame on this
palette so a page of videos looks like one product.

## Text on screen

Terminal output is cleaned before it is painted: emoji are stripped, `✔`→`✓`,
`❯`→`›`, `⏎`→`Enter`, `↑↓`→`Up/Down`. This is why finished frames carry no
escape-sequence artifacts, and it is the rule to follow for any hand-produced
frame as well.

## Accessibility

- Every beat is narrated end to end; a silent stretch is a defect, and a video
  with no audio track does not ship.
- Narration describes what changed on screen, so the video is usable with the
  picture minimised or unseen.
- Body text is `#F0F6EB` on `#102019` — near-white on near-black, not grey on
  grey. Do not dim body text to "soften" a frame.
- When captions are published alongside a video, wrap cues at roughly 44
  characters. An overflowing cue reads as a wall of text on a phone.

## Reject and redo when

- A viewer who has never used jsn cannot tell what the command does.
- Any frame is clipped, wrapped mid-word, or carries escape-sequence artifacts.
- A beat is a flag listing rather than work.
- The video restates the page prose without showing it.
- A beat mutates a record and the after state is not shown.

Capture against a PDI mutates real records. Use the sandbox instance and let the
proof beat show the cleanup.
