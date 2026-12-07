# Link Colorer — codebase survey + scroll-reset hunt

Branch: `feat/link-gender-indicators` (base `master`, tip `0141a55`), HEAD `2933ffb`, repo
`/Users/caffae/Notes/TestPlugin/.obsidian/plugins/links-coloring`.
Investigation date: 2026-12-07. Read-only: no files in `src/`, `styles.css`, or `test/` were modified.

Prior coverage in `research/` that this file builds on (not duplicated):
`perceptual-link-color-distinctness-2026-12-05.md` (ΔE00 design memo), `non-color-indicators-prep-2026-12-05.md`
(pipeline hooks), `supercharged-links-mobile-live-preview-findings.md` (CM6/mobile behaviour),
`perf-public-api-cost-2026-11-29.md`, `obsidian-editor-compat-2024-2026.md`.

---

## 1. Overview

### 1.1 Entry point and build

- Entry is `src/main.ts` (`package.json` has `"main": "main.js"`; esbuild bundles `src/main.ts` →
  `main.js` — `esbuild.config.mjs:9`, `esbuild.config.mjs:53`).
- `main.js` and `link-colorer/main.js` are gitignored build artifacts (`.gitignore:11-13`).
- Manifest: id `link-colorer`, name "Link Colorer", version **2.1.1**, `minAppVersion 0.15.0`,
  `isDesktopOnly false` — `manifest.json:2-8`. `package.json` still says `"version": "2.1.0"`
  (stale relative to the manifest; `git diff master...HEAD -- manifest.json` is the `2.1.0 → 2.1.1` bump).
- The plugin class is `LinkColorPlugin extends Plugin` in `src/main.ts`, `onload()` at `src/main.ts:751`.

### 1.2 Module structure (`src/`)

| File | Lines | Role |
|---|---|---|
| `main.ts` | 1721 | Plugin lifecycle, reading-view DOM colouring, CM6 `ViewPlugin`, commands, event wiring |
| `color-core.ts` | 362 | Cached colour computation, global `textColorMap` / `linkPaletteIndexMap` / `colorUsageMap` (`color-core.ts:29-33`), `getColor()` (`:255`) |
| `color-utils.ts` | 518 | Hashing, prefix stripping, palette index load-balancing (`:447`), `applyAggressiveVariant()` (`:329`) |
| `color-distance.ts` | 198 | Hand-rolled sRGB→CIELAB + CIEDE2000, Lab LRU cache (`:19`) |
| `page-repair.ts` | 187 | Per-page ΔE00 collision repair, variant ladders (`buildVariantLadder` `:68`, `repairPageColors` `:118`) |
| `settings-data.ts` | 486 | `PALETTES` (`:12`), `LinkColorSettings` (`:423`), `DEFAULT_SETTINGS` (`:459`) |
| `settings.ts` | 499 | Settings tab UI, 5 sections (see 1.3) |
| `public-api.ts` | 262 | Cross-plugin API, `link-colorer:recolor` event (`:137-142`) |
| `performance-config.ts` | 463 | Vault-size tiers, debounce/`LimitedSet`/`perfTracker` helpers |
| `indicators.ts` | 234 | Pure gender-indicator core: normaliser, prefix classifier, revision memo (`getIndicatorMap` `:215`) |
| `indicators-adapter.ts` | 483 | Only indicator file touching Obsidian APIs: target→file resolution, LRU, ≤4-concurrent backfill pump, body CSS custom props |
| `page-repair.ts`, `lru-cache.ts` (144), `phonetic.ts` (187), `collision-stats.ts` (119), `logger.ts` (384), `debug-mobile.ts` (135), `ui/collision-modal.ts` (286) | | support |

### 1.3 Features

- **Commands** (2): `show-link-collision-stats` → `CollisionModal` (`src/main.ts:785-793`);
  `reroll-colors` → new seed + `resetColorState()` + `saveSettings('reroll')` + `forceViewUpdate()`
  (`src/main.ts:795-800`). Settings tab is `LinkColorSettingTab` (`src/main.ts:770`), with sections
  "Visual style", "How links get colors", "Color management", "Indicators", "Statistics"
  (`src/settings.ts:64, 93, 131, 246, 357`).
- **Renderers (2 independent paths)**:
  1. *Reading view / Dataview*: `registerMarkdownPostProcessor` → `colorLinksInElement(el, …, ctx.sourcePath)`
     (`src/main.ts:802-804`), plus a `MutationObserver` per container from
     `setupReadingViewObservers()` (`src/main.ts:807`, `:1046-1106`) and a full sweep
     `recolorAllReadingViews()` (`src/main.ts:1120-1150`).
  2. *Live Preview / Source*: CM6 `ViewPlugin` built by `createLinkColorViewClass()`
     (`src/main.ts:1338`), registered at `src/main.ts:771`, decorations via `Decoration.mark`
     with an inline style string (`generateStyleString`, `src/main.ts:1719-1721`).
- **styles.css** (16.5 KB) is ~330 lines of settings-UI cosmetics plus five note-content rule groups:
  transparent background on decorated spans (`styles.css:335-341`), the `a.cm-underline` inherit fix
  (`styles.css:355-366`), gender glyph geometry (`styles.css:374-403`), a no-op
  `.markdown-preview-view a[style]` block (`:405-412`), mobile `transition`/`will-change`
  (`styles.css:417-431`).
- **Public API**: `createPublicApi()` (`src/main.ts:755`), `window.linkColorerApi`, version constant
  `LINK_COLORER_API_VERSION`; emits `link-colorer:recolor` with reason `settings|reroll|auto-reroll`
  (`src/public-api.ts:137-142`).

### 1.4 What the nested `link-colorer/` directory is

A **release staging folder**, not source and not a nested plugin:
`sendToNovelVault.sh` runs `npm run build`, then `cp main.js manifest.json styles.css link-colorer/` and
`cp -r link-colorer` into the Novel-Writing and ZettelPublish vaults (`sendToNovelVault.sh:5-20`).
`prepareForGitRelease.sh` produces the same folder, zips it to `release.zip`, tags, and runs
`gh release create … main.js styles.css manifest.json` (`prepareForGitRelease.sh:1-31`).
Verified: `link-colorer/main.js`, `manifest.json`, `styles.css` are byte-identical to the repo-root copies;
git tracks only `link-colorer/manifest.json` and `link-colorer/styles.css` (`git ls-files link-colorer`).
So `link-colorer/` = deploy artifact mirror, checked in only for the two text files.

---

## 2. Scroll bug hunt — "page bounces back to the previous position, repeatedly"

### 2.1 Negative results first (what is *not* there)

Searched all of `src/` and `styles.css`:

- **No** `scrollTop` write, no `scrollTo(`, no `scrollIntoView(`, no `window.scroll(`, no `scroll` event
  listener anywhere. (`grep -rn "scroll" src/ styles.css` returns only comments plus the
  `.collision-scroll-hint` settings-modal class, `styles.css:682`.)
- **No** `requestAnimationFrame`, no `innerHTML =`, no `replaceChild`, no `element.replaceWith`, no
  `setAttribute("style", …)` on containers.
- **No** DOM node is created or destroyed by the colour pipeline. Colours are written as
  `el.style.setProperty(…, "important")` on existing `<a>` nodes (`src/main.ts:136-139`) and as CM6
  `Decoration.mark` attributes (`src/main.ts:1664-1676`).
- The repair/collision pass never removes content, so it cannot by itself move the document's total
  height.

Conclusion: the plugin never sets scroll position. Any "bounce" must come from *re-layout / re-render
churn* (scroll anchoring, decoration-node replacement, or an editor reconfiguration) rather than a
direct scroll write.

### 2.2 Suspects, ranked

Every suspect below is a real code path with a file:line, a trigger, the DOM effect, and the reason it can
fight a user's scroll.

**S1 — Whole-container repaint storm driven by the indicator backfill pipeline (highest suspicion).
Confidence: high that it is the amplifier, medium that it is the root cause.**

- Trigger chain: reading a note → `buildDecorations()` calls
  `indicatorAdapter.syncIndicatorClass()` for each carrier link (`src/main.ts:1658-1662`); a memo miss
  queues a backfill (`syncIndicatorClass` `src/indicators-adapter.ts:143-152`, `queueBackfill` `:283-300`);
  the pump drains in batches of ≤4 (`MAX_CONCURRENT_READS`, `src/indicators-adapter.ts:78`, `pump()`
  `:310-348`); when a drain stored something it does `bumpIndicatorRevision(); this.refresh()`
  (`:341-350`), where `refresh` is a 250 ms debounce of `host.refreshIndicators()`
  (`REFRESH_DEBOUNCE_MS`, `:81`, `:124`).
  `refreshIndicators()` is `void this.forceViewUpdate()` (`src/main.ts:1302-1305`).
- `forceViewUpdate()` (`src/main.ts:1267-1296`) then does, in order:
  1. `priorityPrecompute()` (recomputes colours for open files),
  2. `iterateAllLeaves` → `view.dispatch({})` on **every** markdown editor (`:1280-1287`),
  3. `app.workspace.updateOptions()` (`:1289`),
  4. `recolorAllReadingViews()` (`:1292`) → `colorLinksInElement` over **every** preview/source container,
     four `style.setProperty` writes per `<a>` (`:136-139`),
  5. `setupReadingViewObservers()` (`:1295`) → disconnect + reconnect every MutationObserver, and each
     observer creation immediately runs a **full** initial colour pass (`:179`).
- DOM effect: on a cold note open (and on every `metadataCache:changed`, see S3) a burst of full-document
  inline-style rewrites + a `workspace.updateOptions()` reconfiguration of every markdown view. Obsidian's
  own typings call `updateOptions()` "fairly expensive, so it should not be called frequently"
  (`node_modules/obsidian/obsidian.d.ts:6849-6854`). It is the API that re-applies editor extensions
  (`:6849-6851`), i.e. it reconfigures CM6 state for each open view.
- Why it fights scroll: each repaint invalidates style for the whole document while the user is mid-scroll;
  and if the preview/editor is re-measured or re-anchored on reconfiguration, Chromium's scroll anchoring
  restores the *saved* anchor — which is the "snap back to where I was" symptom, repeated once per
  backfill wave/paint cycle. This is the only code path in the plugin that repeatedly forces a
  document-wide repaint while the user is idle-scrolling.
- Note: it does **not** loop forever. `pump()` only bumps when `storedNewValue` is set, i.e. when a value
  actually landed (`src/indicators-adapter.ts:341-350`); unresolved targets only record
  `resolveAttempts` and are retried after `UNRESOLVED_RETRY_MS = 5000` (`:79`, `resolveTarget` `:349-377`),
  and a retry that fails again stores nothing, so no bump. The loop is *bounded* but multi-stage.

**S2 — Self-retriggering MutationObserver: the plugin mutates the attribute it watches.
Confidence: high (mechanism is certain; magnitude is per-container).**

- The observer watches `childList + subtree + attributes` with
  `attributeFilter: ["data-href", "href", "class"]` (`src/main.ts:223-228`).
- The colour pass now writes **class** attributes on the same anchors it just coloured:
  `syncElementClass(link, cls)` does `el.classList.remove(...)` / `el.classList.add(cls)`
  (`src/indicators-adapter.ts:173-179`), called from `src/main.ts:144-150`.
- Trigger → effect: any single mutation (e.g. one new link added, or one class written by us) causes
  `shouldRecolor` (`src/main.ts:181-221`) and then a **full-container** `colorLinksInElement` pass — not a
  pass scoped to the mutated node. That pass rewrites 4 style properties on *every* link in the container
  and re-writes classes, which produces one more attribute mutation → one more full pass. It converges
  (the second pass writes identical values, so no third), but every pass is O(links × 4) style writes plus
  a `repairPageColors` walk (`src/main.ts:119-125`).
- Why it fights scroll: in Live Preview, CM6 re-renders lines as you scroll; anything with an `<a>`
  inside `.markdown-source-view` (embeds, HTML blocks, unresolved links) makes the observer fire, and each
  fire repaints the whole editor container — i.e. a scroll-driven repaint engine. `class` was in the
  filter before this branch, but **nothing in the plugin wrote classes into those containers on master**,
  so the branch is what made the observer self-feeding (see S5, commit 31666ba).

**S3 — `metadataCache:changed` → `forceViewUpdate()` while the user reads/edits.
Confidence: medium-high.**

- `IndicatorAdapter.attach()` subscribes to `metadataCache.on("changed")` → 500 ms debounce
  (`METADATA_DEBOUNCE_MS = 500`, `src/indicators-adapter.ts:80`, created `:120-123`, subscribed `:128-134`)
  → `invalidateFile()` (`:205-227`) → if anything changed, `bumpIndicatorRevision()` + `this.refresh()` (250 ms) →
  `forceViewUpdate()` (S1's chain).
- Obsidian's metadata cache updates a couple of seconds *after* you stop typing, so this fires during
  normal reading/editing of the open note, not only on navigation. Every hit runs the full S1 sequence.
- `css-change` does something similar but heavier — clears every cache, recomputes, then
  `updateOptions()` + `recolorAllReadingViews()` (`src/main.ts:856-880`).

**S4 — Mobile `resize` handler: a scroll triggers the repaint that fights the scroll.
Confidence: medium-high *on mobile only*.**

- `registerDomEvent(window, "resize", …)`, mobile-only, debounced by `mobileDebounceMs`
  (100–250 ms depending on vault tier: `src/performance-config.ts:85-132`), then
  `setupReadingViewObservers()` + `recolorAllReadingViews()` (`src/main.ts:823-837`).
- On iOS/WKWebView, scrolling collapses/expands browser/Obsidian chrome and changes the visual viewport,
  which fires `resize`. So the sequence *scroll → resize → debounced full repaint → layout* repeats for as
  long as the user keeps scrolling. This is the cleanest "repeatedly while scrolling" trigger in the
  codebase, and it is mobile-only, matching the mobile-centric fix history of this branch.

**S5 — CM6 decoration rebuild on every viewport change, with attrs that can differ.
Confidence: medium (jank), high for the "colours flip while scrolling" part.**

- `update()` rebuilds whenever `docChanged || viewportChanged || seedChanged || hashModeChanged ||
  indicatorRevisionChanged || resetGenerationChanged || focusChanged || treeChanged`
  (`src/main.ts:1405-1414`). `viewportChanged` = every scroll step; `treeChanged` = every background-parse
  advance; `focusChanged` = every click/focus shift.
- Each rebuild re-runs `syntaxTree(...).iterate` over the visible ranges, `getColor` per text node, and
  `repairPageColors` over only the **visible** targets (`src/main.ts:1640-1648`). Because the repair walk is
  order-dependent over that window, the same link can get a different displayed variant depending on
  scroll position — an acknowledged limitation (`README.md:106`, `BLUEPRINT.md:58`).
- CM6 only reuses a decoration node when attributes are equal: `MarkDecoration.eq` compares `attrs` with
  `attrsEq` (`node_modules/@codemirror/view/dist/index.js:313-315`, `:48-60`). When the repaired colour
  flips, the node is replaced. Replacing nodes under the scroll position is exactly what makes Chromium's
  scroll anchoring re-pick an anchor and jump.
- Cost per scroll step on mobile: full syntax-tree walk of the viewport + repair pass + a `console.log`
  per build (`src/main.ts:1678-1680` — fires on every build because `isMobile && linkCount > 0`).

**S6 — Parse-retry chain dispatching empty transactions every 200 ms.
Confidence: low-medium (bounded, early in a note's life).**

- `scheduleParseRetry()` (`src/main.ts:1450-1478`) re-dispatches `view.dispatch({})` and re-schedules up to
  `PARSE_RETRY_MAX = 20` times at `PARSE_RETRY_DELAY_MS = 200` (`src/main.ts:254-255`) — up to ~4 s of
  periodic dispatches immediately after a note opens. Each dispatch runs `update()`; while the parser is
  advancing, `treeChanged` is true, so decorations rebuild. Note the code guards IME (`view.composing`,
  `:1471`) but nothing guards scroll.

**S7 — CSS that changes inline-box geometry on state change.
Confidence: medium as a contributing reflow source.**

- `.lc-ind-f::before, .lc-ind-m::before { font-size: 0.55em; vertical-align: super; margin-right: 0.1em; }`
  (`styles.css:387-397`). Adding/removing that class changes the anchor's inline box; `vertical-align:
  super` can grow the line box, so a glyph landing above the viewport shifts everything below it.
  Glyph classes arrive asynchronously (per backfill wave), so this reflow is *repeated* shortly after a
  note opens — the same window in which the user starts scrolling.
- `a.cm-underline:has(.consistent-link-target), … :has(+ …)` with `!important` colour inherit
  (`styles.css:355-366`). `:has()` invalidation is the expensive part: every decoration rebuild in the
  editor invalidates these selectors for all anchors in the document. Combined with S5 (rebuild per scroll
  step) this is a document-wide style recomputation per scroll step.
- `.is-mobile .cm-line .consistent-link-target { will-change: color, -webkit-text-fill-color; }`
  (`styles.css:424-431`) promotes every decorated span to its own composited layer on mobile; decorations
  are recreated on scroll (S5), so layers are churned during the gesture.

### 2.3 What the branch changed (`git log --oneline master..HEAD`, 18 commits, 2026-12-05 → 2026-12-07)

```
2933ffb DOCS  blueprint — mobile confirmed, per-device enablement
58e78aa DOCS  document mobile support
5444ebc DOCS  blueprint update
89c879c CHORE bump 2.1.1
dbee79d FIX   split :has() rule so pre-15.4 WebKit keeps the mobile inherit fix     (Dec 7 13:34:21)
97d6e1b FIX   per-view paint tracking so reroll repaints every LP view (+ mobile dispatch) (Dec 7 13:34:20)
e7dd6d8 DOCS  blueprint — gender glyph indicators
7a30798 CHORE re-stage artifacts
094225a TEST  adapter race/drain/regression coverage
31666ba FIX   rebuild markers on backfill bumps; one glyph span per link; resolve via sourcePath (Dec 5 21:06)
8c103db FIX   indicator adapter hardening
05a3751 CHORE rebuild staging copy
c2a7d27 TEST  indicator adapter tests
a5ab031 FEAT  render gender indicators in both renderers — mark classes, <a> classes
4148e55 FEAT  metadata adapter (LRU, backfill pump, style tag)
56ac5aa FEAT  indicator settings
18a01f7 FEAT  pure indicator core
e93afb3 DOCS  research memos
```

**31666ba** (the biggest single delta to the paint path):
`applyIndicators` flag threaded through the DOM passes (`src/main.ts:69, 143-151, 172-176`), so every
reading-view pass now also writes `lc-ind-f/m` classes onto anchors — the self-feeding observer of S2 —
and `syncIndicatorClass()` runs for every anchor in every full-container pass (which can queue backfills,
feeding S1). It also added `indicatorRevisionChanged` (per-instance seed-like term) to the CM6 rebuild
predicate, so **every** backfill now forces a full decoration rebuild of **every** view.

**97d6e1b** (the amplifier):
- per-instance paint tracking replaces module sentinels (`src/main.ts:1349-1352`, `:1696-1700`);
  `colorResetGeneration` bumped in `resetColorState()` (`:1195`).
- `forceViewUpdate()` **drops the mobile skip** and switches `iterateRootLeaves` → `iterateAllLeaves`
  (`git show 97d6e1b -- src/main.ts`, hunk at former lines 1279-1295; current `src/main.ts:1276-1287`).
  Before this commit, mobile never ran `view.dispatch({})` at all; now every backfill wave dispatches into
  every editor on the phone as well, and `workspace.updateOptions()` runs there too (`:1289`).

**dbee79d** (CSS split, `styles.css:346-366`): purely a correctness fix for WebKit < 15.4 (an unknown
selector kills a whole comma-separated rule). It *keeps* the four `:has()` selectors and only moves them
into their own rule, so the `:has()` cost of S7 is unchanged by this commit; `git show dbee79d -- styles.css`
shows no other change.

### 2.4 Verdict: the change that most plausibly introduced scroll fighting

**Pair `31666ba` + `97d6e1b`, and name `31666ba` as the origin.**

Reasoning:
- On master the paint path could only be triggered by real document changes, and on mobile
  `forceViewUpdate()` never dispatched into editors at all. After `31666ba`, every reading-view pass
  writes a class into a container the plugin itself observes with `attributeFilter: [… "class"]`, and the
  indicator revision enters the CM6 rebuild predicate — so a background metadata read now causes a
  *full-document* repaint across all views. After `97d6e1b` that same full repaint also runs on mobile,
  where the resize-during-scroll handler (S4) is armed.
- `dbee79d` is a CSS split only; it neither adds nor removes `:has()`. It is a co-factor for cost, not a
  cause of the reset.

If the report is mobile-specific, S4 (resize-during-scroll) is the most likely *trigger*, and
`97d6e1b` is the commit that armed it; if the report is desktop reading view, S1/S2 via `31666ba` is the
likelier chain. Both are consistent with "bounces back, repeatedly" because both re-run the whole pipeline
in debounced waves rather than once.

**Does the colour pipeline repaint the whole document or per element?** Both, depending on renderer:
reading view = whole container per pass (`querySelectorAll` over the container, `src/main.ts:80-82`,
`:126-160`); Live Preview = per visible-range only (`src/main.ts:1525-1530`). **Can it loop?** Not
indefinitely: the class write converges (S2), the backfill bump only fires when a value lands
(`src/indicators-adapter.ts:341-350`), and the parse retry is capped at 20 (`src/main.ts:255`). It is a
multi-wave cascade, not an infinite loop.

---

## 3. Colour pipeline (and why links can go too dark on dark backgrounds)

### 3.1 Deterministic base colour

`getColor(text, settings, isDarkMode, shouldCache, recordStats)` (`src/color-core.ts:255-345`):
1. optional prefix strip (`ignorePrefix`, `color-utils.stripPrefix`) — `:271-275`;
2. hash the cleaned lowercase text with the configured `hashMode` (`strict-full` / `strict-acronym` /
   `phonetic-ipa` / `random`); `random` is a separate path (`:262-264`, `getRandomColor` `:105`);
3. palette = `PALETTES[settings.palette]`, branch `dark` vs `light` on `isDarkMode` (`:318-320`);
4. index chosen by `selectPaletteIndexWithLoadBalancing()` (`color-utils.ts:447-499`) — least-used palette
   slot, tie-broken by a secondary hash, usage counts normalised at 50 (`:405`);
5. `applyAggressiveVariant(baseColor, variantSeed, usageCount, isDarkMode, settings)` (`color-utils.ts:329-396`);
6. cache key = palette + light/dark + `darkModeRevision` + seed + **range key** + hashMode + cleaned text
   (`buildCacheKey`, `color-utils.ts:509-519`).

### 3.2 The hue/shade "variant" (the part users describe as "proximity adjustment")

`applyAggressiveVariant` (`src/color-utils.ts:329-396`), in HSL:
- **Hue**: a usage-driven "fan": `spreadMagnitude = ceil(min(usage,6)/2) * 15`, alternating sign by parity,
  capped at ±60° (`:348-353`), plus deterministic noise `(rand(3)-0.5)*20` → **±10°** (`:352`).
  Net hue shift up to **±70°**.
- **Saturation**: clamped into `darkSaturationMin..Max` (default **70–90**) or
  `lightSaturationMin..Max` (default **70–90**) after noise of ±(range×0.3)/2 → ±3 (`:357-371`).
- **Lightness**: not a shift but a *re-pin to the theme's band*: dark → target
  `(darkLightnessMin+darkLightnessMax)/2 = 67.5` with ±(15×0.2)/2 ≈ **±1.5**, clamped 60–75;
  light → target `(35+45)/2 = 40`, ±1.5, clamped 35–45 (`:374-392`; the branch computes L from the band
  midpoint rather than the palette's own L).

So: the *per-link hue spread grows with how many times that palette slot has been used*. That is global
usage, not spatial proximity — but it is the mechanism that makes neighbouring links "fan apart", and it
is why two links can end up 70° apart from the same palette entry.

### 3.3 The actual per-page "proximity" pass

`repairPageColors(targets, getBaseColor, {enabled, threshold})` (`src/page-repair.ts:118-167`):

- **Where proximity is measured: nowhere geometric.** There is no `getBoundingClientRect`, no
  `offsetTop`, no character distance, no paragraph index. "Proximity" = **document order of unique
  targets in the rendered pass** (`:119-131`), i.e. the co-visibility unit is "links rendered in this
  container (reading view) / in this viewport (Live Preview)". This is the memo's *Rank 1*
  "stable base + deterministic per-page repair"; the geometry-weighted *Rank 3* ("proximity-weighted
  assignment") is explicitly **not implemented** — `perceptual-link-color-distinctness-2026-12-05.md`
  §Rank 3 and `BLUEPRINT.md:55` ("Palettailor-style proximity weighting are not implemented").
- **Logic**: walk targets in order; if the base colour's ΔE00 against **every already-assigned colour**
  (`clearsFloor`, `:169-175`) is ≥ threshold, keep the base; otherwise take the first ladder variant that
  clears the floor, else a deterministic round-robin over `[base, …ladder]` (`roundRobinVariant` `:178-181`).
  The floor is clamped to **6…20** (`MIN_REPAIR_THRESHOLD`/`MAX_REPAIR_THRESHOLD`, `:26-27`), default **12**
  (`DEFAULT_SETTINGS.repairDeltaEThreshold`, `settings-data.ts:478`), toggle `pageCollisionRepair` default
  `true` (`:477`).
- **Variant ladder**: `HUE_ROTATIONS_DEG = [-60,-48,-36,-24,-12,0,12,24,36,48,60]` combined with
  `LIGHTNESS_DELTAS = [-0.24,-0.12,0.12,0.24]` in L* units (`page-repair.ts:48-52`), i.e. **±12 and ±24
  L\***, skipping near-grays (`MIN_RGB_SPREAD = 12`, `:55`), ladders cached per base hex (256 entries, `:33`).
  Variants are **display-only**; caches keep base colours (`:20-21`, and `getColor(..., false)` at
  `src/main.ts:1641`).

### 3.4 Theme detection

Only one test, three copies of it: `document.body.classList.contains("theme-dark")` —
`src/main.ts:71` (reading view), `src/main.ts:1482` (Live Preview), plus `src/public-api.ts:127`,
`src/ui/collision-modal.ts:90`, `src/settings.ts:486`. There is **no** background-colour sampling, no
luminance probe, no `prefers-color-scheme` query, no computed-style read (`getComputedStyle` never appears
in `src/`).

### 3.5 Why links become too dark on dark backgrounds — concretely

1. **Binary theme flag, one class name.** If the note is dark for any reason other than
   `body.theme-dark` — a theme/snippet that paints a dark note background while the body class stays
   `theme-light`, a per-view dark background, a PDF/export context, or a CSS-snippet overlay — the plugin
   takes the `light` branch: `lightLightnessMin/Max = 35…45` HSL L (`settings-data.ts:474-475`). L\* 35–45
   on a dark background is near-invisible. Nothing re-checks.
2. **Repair variants move lightness with no contrast guard.** `LIGHTNESS_DELTAS` includes **−0.24**
   (`page-repair.ts:51`) → a dark-branch colour at L 60–75 can drop to **L ≈ 36–51**, and a light-branch
   colour at 35–45 can drop to **L ≈ 11–21**. `perturbedHex` clamps only to `[0,100]` in CIELAB
   (`page-repair.ts:79-88`); `isNearGray` rejects low-chroma results only (`:92-97`).
3. **Saturation clamp at 70–90 %** (`:357-371`) with fixed L can produce genuinely dim colours for
   cool/dark hues (e.g. a blue at L 40 is much darker perceptually than a yellow at L 40); the palette
   itself encodes that (e.g. `#2962FF`, `#0f4b6e`, `#076678` in the light arrays, `settings-data.ts:47-53,
   104-110, 168-174`).
4. **Minimum-contrast clamp: none exists.** No WCAG relative luminance, no contrast-ratio computation, no
   `--text-normal`-relative check anywhere (`grep -rn "contrast|lumin|WCAG" src/` → only two comments and
   a CIELAB clamp). The *only* guard is the ΔE00 floor, which is a *distinctness* metric (perceptual
   distance between two coloured things), not a *legibility* metric (colour vs background).

Where the "proximity adjustment" lives as configuration: settings toggle
"Repair collisions between links on the same page" and slider "Collision distinctness floor (ΔE00)"
(`src/settings.ts:187-212`), backed by `pageCollisionRepair` / `repairDeltaEThreshold` in
`settings-data.ts:476-478`; the magnitudes are code constants in `page-repair.ts:48-55` and
`color-utils.ts:348-353`; the theme bands are user-visible settings `dark*/light*` in
`settings-data.ts:468-475`.

---

## 4. Build / test / deploy

- **Scripts** (`package.json:6-14`): `dev` = `node esbuild.config.mjs` (watch, inline sourcemap);
  `build` = `tsc -noEmit -skipLibCheck && node esbuild.config.mjs production` (minify, no sourcemap);
  `test` = `vitest run`; `test:watch` = `vitest`; `lint` = `eslint .`; `version` = `node version-bump.mjs`.
  Note `package.json "type": "module"`.
- **Tests**: `vitest.config.ts` includes `test/**/*.test.ts`, excludes `*.bench.test.ts`, aliases the
  `obsidian` module to `test/obsidian-mock.ts` (`vitest.config.ts:5-17`). Benchmarks run separately via
  `vitest.bench.config.ts` (`include: test/**/*.bench.test.ts`, `testTimeout: 120_000`) with
  `NODE_OPTIONS="--expose-gc" npx vitest run --config vitest.bench.config.ts`.
  Suites in `test/`: `bugfixes`, `collision-stats`, `color-distance`, `page-repair`, `plugin-api`,
  `public-api`, `indicators`, `indicators-adapter` (+ `api-perf.bench`). BLUEPRINT reports 162/162 passing.
  CI: `.github/workflows/lint.yml` (lint only, no test job).
- **`sendToNovelVault.sh`** (repo root, run from the repo root): `npm run build` → `mkdir -p link-colorer`
  → copy `main.js`, `manifest.json`, `styles.css` into `link-colorer/` → `cp -r link-colorer` into
  `/Users/caffae/Notes/Novel-Writing/.obsidian/plugins/` and
  `/Users/caffae/Notes/ZettelPublish (Content Creator V2 April 2025)/.obsidian/plugins/`
  (`sendToNovelVault.sh:1-20`).
- **`prepareForGitRelease.sh`**: `npm version patch --no-git-tag-version` → stage → copy to Novel-Writing
  → zip `release.zip` → commit + `git tag <version>` → `git push origin tag` → `gh release create`
  (`prepareForGitRelease.sh:1-31`).
- **Version**: `manifest.json:4` = **2.1.1**; `versions.json` maps `2.1.0` and `2.1.1` → `0.15.0`
  (`versions.json:5-6`). `package.json:3` is still `2.1.0`.

---

## 5. Branch scope (`git diff master...HEAD --stat`) — 18 files, +2412 / −66

| File | Δ | Purpose |
|---|---|---|
| `src/indicators.ts` | +234 | New pure gender-indicator core: `normalizeGender`, prefix classifier, `chooseIndicatorCarrier`, revision memo (`getIndicatorMap` `:215`) |
| `src/indicators-adapter.ts` | +483 | New Obsidian-side adapter: link→file resolution, LRU gender/target/attempt caches, ≤4-concurrent backfill pump, body CSS custom props `--lc-ind-f/m` |
| `src/main.ts` | +157/−45 | Wire indicators into both renderers (`applyIndicators`, carrier classes), per-view paint tracking + `colorResetGeneration`, drop mobile dispatch skip |
| `src/settings.ts` | +114/−1 | New "Indicators" settings section (enable, glyph style, female/male glyph, prefixes, gender key) |
| `src/settings-data.ts` | +23 | Six indicator settings + defaults |
| `styles.css` | +44/−4 | `.lc-ind-f/.lc-ind-m` glyph geometry, `:has()` rule split, reading-view glyph colour inherit |
| `link-colorer/styles.css`, `link-colorer/manifest.json` | +44/−4, +1/−1 | Staged deploy artifacts (see 1.4) |
| `manifest.json`, `versions.json` | +1/−1, +2/−1 | Version 2.1.0 → 2.1.1 |
| `test/indicators.test.ts` | +212 | New: normaliser corpus, prefix classifier, carrier choice, revision memo |
| `test/indicators-adapter.test.ts` | +540 | New: backfill, retry guard, stale-refill/invalidation, settings resets, drain/rejection |
| `test/plugin-api.test.ts` | +200/−5 | Predicate tests (flagless update rebuilds exactly once), paint-generation, mobile dispatch |
| `test/obsidian-mock.ts` | +7 | Mock additions for the new APIs (`iterateAllLeaves`, etc.) |
| `research/non-color-indicators-prep-2026-12-05.md` | +127 | Pipeline-hook research memo for the indicator layer |
| `research/novel-vault-link-metadata.md` | +191 | Vault metadata survey (gender coverage 52 %, value corpus) |
| `README.md` | +3 | Mobile bullet, per-device enablement note |
| `BLUEPRINT.md` | +29/−4 | Session log entries |

No file outside those was touched; `page-repair.ts`, `color-core.ts`, `color-utils.ts`, `color-distance.ts`
are **unchanged by this branch** (the repair pass predates it: master `39e7839`).

---

## 6. Open questions / what I could not verify

1. **Does `workspace.updateOptions()` actually re-anchor scroll in Obsidian 1.10?** The typings only say it is
   "fairly expensive" (`obsidian.d.ts:6849-6854`). I could not run Obsidian here, so S1's *jump* mechanism
   (vs. pure jank) is inferred from Obsidian's reconfiguration semantics, not observed. A cheap test:
   temporarily comment out `updateOptions()` in `forceViewUpdate()` (`src/main.ts:1289`) and in
   `saveSettings()` (`:1170`) and see whether the bounce persists.
2. **Does Live Preview in current Obsidian put real `<a>` nodes inside `.markdown-source-view`?** If yes, S2
   fires on every CM6 scroll render; if no (only `<span class="cm-hmd-internal-link">`), S2 is confined to
   reading view and embeds. Worth a one-line `console.count()` in the observer callback to measure.
3. **Is the report mobile or desktop, and reading or Live Preview?** The suspected chains differ (S4 vs
   S1/S2/S5). No user-facing repro steps were in the brief.
4. **Cost of one full repaint at realistic note size** — the only measured number in the repo is
   ~45 ms/1000 targets for `repairPageColors` alone (`BLUEPRINT.md:58`); style-write and `:has()`
   invalidation cost is unmeasured.
5. `package.json` version (2.1.0) and manifest (2.1.1) disagree; harmless for runtime but will confuse
   `version-bump.mjs` on the next release.
