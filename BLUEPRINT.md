<!--
Blueprint conventions:
- status is one of: active | paused | done | shelved
- Log entries are newest-first, one per work session.
- Agents edit this file; the gallery page is generated from it — never edit the HTML.

Optional icon frontmatter (the Blueprints gallery shows one generated icon per
project; without these keys the prompt is auto-built from title, one_liner, and
the bullets below):
- icon_prompt: full prompt override for the icon image (sanitized, capped at 700 chars)
- icon_seed:   integer; rerolls the icon without changing the prompt
Regenerate an icon with: ./scripts/generate-blueprint-icons.sh --slug <slug> --force
-->
---
title: Links Coloring
one_liner: An Obsidian plugin that colors internal links consistently by hashing the link text, so each link always shows the same distinguishable color.
status: active
updated: 2026-12-05
discord_channel: https://discord.com/channels/1486966847810043924/1497448278739124305
---

## Where it stands

- Working Obsidian plugin: hashes each internal link's text to a stable color from a chosen palette (Vibrant, Pastel, Dracula, Nord, Gruvbox, and more), adjusts for light/dark mode, and exposes a public API other plugins can call.
- The color pipeline is memoized (`getTargetColorMap` is memoized behind the color revision, keeps the newest color per cleaned text) and its contracts and call cost are pinned by tests and benchmarks.
- A Dec 5 research memo set a perceptual bar for palette design: adjacent link text should be at least ΔE00 10 apart. Two palettes fall short today — nord's worst pair measures 6.9 and perceptual_no_neon 9.3.
- Ranked proposals from the memo (two-tier stable base + per-page repair pass, palette expansion via lightness planes, Palettailor-style proximity weighting) are not implemented yet; no source code carries them.

## Log

### 2026-12-05 — Research memo on perceptual link-color thresholds

Analyzed the plugin's color-computation performance and collision-avoidance behavior, then committed a research memo (`research/perceptual-link-color-distinctness-2026-12-05.md`, commit 6dabf97). It covers CIEDE2000 thresholds (ΔE00 ≥ 10 floor for adjacent link text), an OKLab search metric, birthday-collision math for hash→palette assignment, and three ranked algorithm proposals. It also flags two palette defects: nord's worst pair is ΔE00 6.9 and perceptual_no_neon is 9.3, both under the floor. No source code changed.

Next: prototype the top-ranked proposal (two-tier stable base + per-page repair pass) and patch nord and perceptual_no_neon to clear the ΔE00 10 floor.

https://discord.com/channels/1486966847810043924/1578663097672007831
