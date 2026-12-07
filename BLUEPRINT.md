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
updated: 2026-12-07
discord_channel: https://discord.com/channels/1486966847810043924/1497448278739124305
---

## Where it stands

- Working Obsidian plugin: hashes each internal link's text to a stable color from a chosen palette (Vibrant, Pastel, Dracula, Nord, Gruvbox, and more), adjusts for light/dark mode, and exposes a public API other plugins can call. The pipeline is memoized behind the color revision, and its contracts and call cost are pinned by tests and benchmarks.
- A Dec 5 research memo set a perceptual bar for palette design: adjacent link text should be at least ΔE00 10 apart. Two palettes fall short today — nord's worst pair measures 6.9 and perceptual_no_neon 9.3.
- Per-page collision repair is in place: links whose hash color sits under the ΔE00 floor (default 12, toggle in settings) shift to ladder variants of their base in document order; display-only variants, base colors canonical, deterministic O(1) round-robin when a ladder exhausts (~45 ms on a 1000-target collision-dense page). Known limitation: Live Preview repairs only the visible viewport; reading view always repairs the whole page. Palette expansion and Palettailor-style proximity weighting are not implemented.
- New "Indicators" feature sits on branch `feat/link-gender-indicators` (21 commits pushed, not yet merged to master): emoji gender glyphs render before wiki-links whose target basename matches configured prefixes (default `Char - `), default ❀ female / ⚔ male with presets, custom characters, and a kanji 女/男 option; gender comes from the target file's `gender` frontmatter or Dataview inline field; unknown/unmatched links render nothing.
- Implementation: `src/indicators.ts` (pure core) and `src/indicators-adapter.ts` (link→file resolution, frontmatter-first then body-regex backfill into an LRU cache, generation-guarded invalidation, ≤4-concurrent pump, CSS custom-props glyph injection). Dec 7 fixes: color rerolls repaint every Live Preview view and popouts (per-view paint tracking replaced module-level sentinels), gender markers no longer go stale in background tabs, and glyphs got optical size equalization (❀ 0.68em vs ⚔ 0.55em) plus opt-in editor-scoped `--lc-ind-bg` painting the glyph's own background so Dynamic Highlights doesn't show through it. Version is now 2.1.1; analytic review passed, 162/162 tests pass, production build clean, deployed to both vaults with the staging copy byte-identical to the repo `styles.css`, branch fully pushed to origin, still not merged to master. Mobile link coloring is confirmed working on-device (Live Preview and reading mode). Support note, not a risk: Obsidian community-plugin enablement is per-device, so a freshly synced plugin arrives disabled on a new device until enabled in Settings → Community plugins (documented in README, commit 58e78aa).

## Log

### 2026-12-07 — Fix: glyph optical size equalization + opt-in `--lc-ind-bg` sentence background

Two user-reported glyph defects fixed in `styles.css` only (commits 4c5f8ff, 7c60755, bcc73ee; all committed and pushed to origin). (1) Size equalization: ❀ now renders at `0.68em` while ⚔ stays at `0.55em`, because the flower covers less of its em-box and needed the larger size to optically match the crossed swords. (2) The glyph used to show whatever shows behind it, which punched a see-through hole in text highlighted by Dynamic Highlights; a new opt-in `--lc-ind-bg` CSS variable (set on `body` from a CSS snippet — README documents the snippet with a color-mix example, the fork's Dialogue rule colour) paints the glyph with that background instead. Editor-scoped (`.cm-line` only) by design: the DH fork paints nothing in Reading view, so the glyph must stay transparent there. One background color applies to all glyphs; per-rule colors cannot be distinguished. Docs round wrapped it up: README gained a gender-indicator feature bullet and a caveat that the color-mix snippet needs Chromium 111+. Final state verified this session: analytic review passed with no blockers, 162/162 vitest tests pass, production build clean, `sendToNovelVault` deployed to Novel-Writing and ZettelPublish with the staging copy byte-identical to the repo `styles.css`; branch is 21 commits ahead of master, not yet merged.

Next: merge `feat/link-gender-indicators` to master.

https://discord.com/channels/1486966847810043924/1579425186032123914

### 2026-12-07 — Mobile confirmed working; README documents per-device enablement

The user verified on-device that mobile link coloring works in both Live Preview and reading mode — the earlier "stale mobile build" worry was not the cause. The actual explanation: Obsidian community-plugin enablement is per-device, so the synced plugin had arrived disabled on the phone; enabling it in Settings → Community plugins fixed it. README updated (commit 58e78aa): a Mobile bullet under Features, plus a Note covering the per-device enablement gotcha and v2.1.1's instant repaint behavior. Net result: this branch's mobile fixes (dispatch on mobile + the `:has()` CSS split) plus per-device enablement mean mobile is fully working.

Next: merge `feat/link-gender-indicators` to master.

https://discord.com/channels/1486966847810043924/1579329787254669434

### 2026-12-07 — Fix: reroll now repaints every Live Preview view

Diagnosed the user-reported reroll bug: shuffling colors repainted only the first Live Preview pane while other panes stayed stale until a keypress — root cause was module-level "last painted" sentinels consumed by the first CodeMirror view's `update()` after an empty `dispatch({})`. Commit 97d6e1b replaced them with per-view-instance paint tracking, bumped `colorResetGeneration` in `resetColorState` so "Reset color cache" still repaints everything, removed the mobile dispatch skip, and switched `iterateRootLeaves` → `iterateAllLeaves` so popouts repaint too; gender-indicator markers no longer go stale in background tabs. Same session: split the `styles.css` `:has()` rule so pre-15.4 WebKit engines keep the mobile inherit fix (dbee79d), bumped the version to 2.1.1 to help diagnose stale mobile builds (89c879c), added 4 regression tests (162/162 pass, lint unchanged), and deployed via `sendToNovelVault.sh`. Known remaining risk, documented but not fixed: Obsidian Sync excludes `.obsidian/plugins` by default, so a phone may still run a stale pre-October build with no link colors at all; a hidden mobile-diagnostics command was considered and deferred.

Next: merge `feat/link-gender-indicators` to master; decide on the mobile-diagnostics command.

https://discord.com/channels/1486966847810043924/1579329787254669434

### 2026-12-05 — Feature: gender-glyph link indicators

New "Indicators" feature on branch `feat/link-gender-indicators` (11 commits pushed to origin): links resolving to files whose basename matches configured prefixes (default `Char - `) get a glyph before them — default ❀ female / ⚔ male, with presets, custom characters, and a kanji 女/男 option — based on the target file's `gender` frontmatter or a Dataview inline field (`gender:: Female`). New `src/indicators.ts` (pure core) and `src/indicators-adapter.ts` (link→file resolution, frontmatter-first then body-regex backfill into an LRU cache, generation-guarded invalidation, ≤4-concurrent backfill pump with rejection drain, CSS custom-props glyph injection instead of `<style>` tags); the renderers mark carrier spans, the editor rebuild predicate gained an indicator-revision term, and settings gained an "Indicators" group. Reviewed twice (9 issues found and fixed, incl. a conditional blocker on the CM6 rebuild predicate — commits 8c103db, 31666ba, 094225a); 158/158 tests pass; built and deployed to the Novel-Writing and ZettelPublish vaults. Research memos committed: `research/non-color-indicators-prep-2026-12-05.md` and `research/novel-vault-link-metadata.md`. Not yet merged to master and not visually QA'd in Obsidian.

Next: merge `feat/link-gender-indicators` to master.

https://discord.com/channels/1486966847810043924/1578692306117066903

### 2026-12-05 — Perf fix: deterministic round-robin replaces maximin fallback

Replaced the maximin scan in the exhausted-ladder branch of `repairPageColors` with a deterministic O(1) round-robin over [base, ...ladder], indexed by a per-base counter of earlier exhausted assignments (repeats only after a full cycle). On a 1000-target collision-dense page this dropped whole-container repair from ~2 s to ~45 ms. New tests pin determinism and cycle order, plus coverage/pool/duplicate assertions (106/106 pass). Same commit also fixed a broken `eslint.config.mts` plugin declaration (the obsidianmd override wasn't resolvable by eslint 9 at HEAD before this) and added a known-limitation line to README Notes: Live Preview repairs only the visible viewport, so shades can flip while scrolling very collision-dense pages; reading view always repairs the whole page. Commit 39e7839. (Note: the earlier prototype entry's "maximin fallback" wording described the original design, superseded here.)

Next: runtime-test the two renderers against a real vault page, consider patching nord and perceptual_no_neon to clear the ΔE00 10 floor.

https://discord.com/channels/1486966847810043924/1578663097672007831

### 2026-12-05 — Prototype: per-page collision repair shipped

Implemented the memo's Rank 1: on every page render, unique targets are walked in document order and any later link whose color would sit under the ΔE00 floor vs an already-assigned color is shifted to the nearest precomputed variant of its base (maximin fallback once a ladder exhausts). New `src/color-distance.ts` (hand-rolled sRGB→CIELAB + CIEDE2000, validated against Sharma test vectors; the brief's pair-4 quote had a typo — published b1 is -84.2814, verified against culori) and `src/page-repair.ts` (variant ladders cached per base hex; pure, deterministic repair). Settings add a repair toggle and a ΔE00 floor slider (default 12, clamp 6–20). Both renderers wired: reading view colors from one repair map; Live Preview records canonical base colors only (variants are display-only, typing never pins cache entries). `resetColorState`, theme changes, hash-mode changes, and unload clear the repair caches. 105/105 tests pass (22 new), build clean, api-perf bench unchanged (warm p50 0.625µs), sendToNovelVault deployed. Commits a9e4432, 16cae53, 00ec637, 0b383c0.

Next: runtime-test the two renderers against a real vault page (wiring is typechecked and traced but has no DOM/CM6-level test), consider patching nord and perceptual_no_neon to clear the ΔE00 10 floor.

https://discord.com/channels/1486966847810043924/1578663097672007831

### 2026-12-05 — Research memo on perceptual link-color thresholds

Analyzed the plugin's color-computation performance and collision-avoidance behavior, then committed a research memo (`research/perceptual-link-color-distinctness-2026-12-05.md`, commit 6dabf97). It covers CIEDE2000 thresholds (ΔE00 ≥ 10 floor for adjacent link text), an OKLab search metric, birthday-collision math for hash→palette assignment, and three ranked algorithm proposals. It also flags two palette defects: nord's worst pair is ΔE00 6.9 and perceptual_no_neon is 9.3, both under the floor. No source code changed.

Next: prototype the top-ranked proposal (two-tier stable base + per-page repair pass) and patch nord and perceptual_no_neon to clear the ΔE00 10 floor.

https://discord.com/channels/1486966847810043924/1578663097672007831
