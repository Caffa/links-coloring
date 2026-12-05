# Prep memo: non-color link indicators (ideation input)

Date: 2026-12-05
Purpose: ground the "subtle non-color visual indicators on links" ideation in how the plugin actually works. Read-only exploration; no code changed.

---

## A. Decoration pipeline

Two independent renderers, both driven by link **text** (never resolved files):

### Live Preview / Source mode (CodeMirror 6)

- Extension: `createLinkColorExtension` — `src/main.ts:1594-1598` — `ViewPlugin.fromClass(viewClass, { decorations: v => v.decorations })`, registered **bare (no `Prec` wrapper)** at `src/main.ts:751-752`.
- View plugin class: `createLinkColorViewClass` — `src/main.ts:1288-1592`.
- `buildDecorations()` (`src/main.ts:1405-1590`):
  1. Iterates `view.visibleRanges`, walks `syntaxTree(view.state)` (`src/main.ts:1450`).
  2. Detects `formatting-link-start` / `formatting-link-end` nodes; buffers target text; skips embeds (`![[]]`); handles `|` alias (target = pre-pipe text).
  3. Collects `pendingDecos` (from/to/target/isAlias) + unique repair targets.
  4. Colors via one `repairPageColors()` pass (base colors canonicalized in caches first, `src/main.ts:1537-1545`; display variants via no-cache lookups, `src/main.ts:1551-1558`).
  5. **THE insertion point — `src/main.ts:1560-1573`:**
     ```ts
     builder.add(deco.from, deco.to,
       Decoration.mark({
         attributes: { style: generateStyleString(color, plugin.settings) },
         class: deco.isAlias ? "consistent-link-alias" : "consistent-link-target",
       }));
     ```
     An indicator can hook here by (a) adding a class / data attribute to this mark, (b) emitting a second `Decoration.mark` or `Decoration.widget` (SL-style `HeaderWidget`, see research/supercharged-links §1.5), or (c) extending `generateStyleString` with a custom property consumed by CSS.
- Inline style emitted: `generateStyleString()` `src/main.ts:1607-1609` — `color / -webkit-text-fill-color / --link-color / --link-external-color`, all `!important`, single-line no-whitespace (mobile WebKit strictness).
- Rebuild predicate `src/main.ts:1334-1340`: `docChanged || viewportChanged || seedChanged || hashModeChanged || focusChanged || treeChanged`. The syntax-tree term (`src/main.ts:1333`) is **already implemented** (the SL #289 fix). Plus a bounded parse-retry loop `src/main.ts:1375-1403` (200ms × 20).
- DOM nesting in LP: Obsidian wraps link text in `<a class="cm-underline">` inside/outside the mark span; `styles.css:353-361` already neutralizes it with `color: inherit !important` + `:has()` selectors.

### Reading view / Dataview (DOM)

- Post-processor: `registerMarkdownPostProcessor` → `colorLinksInElement` — `src/main.ts:778-780`, fn at `src/main.ts:62-146`.
- Selector `src/main.ts:75-79`: `'a.internal-link, a[data-href], a.is-unresolved, a.internal-link-link'`.
- Target string: `data-href` || `href` || textContent, URL-decoded (`src/main.ts:96-104`).
- **Second insertion point — `src/main.ts:124-136`**: per-`<a>` loop doing `link.style.setProperty(...)`. Indicator = add class / data attribute / append a small span child here.
- Dynamic coverage: MutationObservers per pane — `observeLinksInContainer` (`src/main.ts:152-213`), `setupReadingViewObservers` (`src/main.ts:1021-1069`) observing `.markdown-preview-view`, `.markdown-source-view`, and on mobile `.markdown-reading-view`; re-observed on `layout-change`, recolored on `active-leaf-change` (debounced) and mobile `resize`.

### Forced refresh paths

`resetColorState()` (`src/main.ts:1140-1166`) clears all caches and bumps the color revision; `forceViewUpdate()` (`src/main.ts:1225-1254`) → priorityPrecompute + `workspace.updateOptions()` (mobile-safe; desktop also dispatches `{}` into each `editor.cm`) + recolorAllReadingViews. Any new indicator state must be cleared/bumped through these same paths.

## B. Color system

- **19 palettes** in `PALETTES` (`src/settings-data.ts:11-407`), each `dark[]` + `light[]`, mostly **7–8 colors** (onedark/synthwave 6, perceptual_vibrant 7; perceptual_* are CIELAB-optimized, `docs/perceptual-palettes.md`).
- Hash modes (`HashMode`, `src/settings-data.ts:411-415`): `random`, `strict-full` (default), `strict-acronym`, `phonetic-ipa`. Hash: `djb2Hash` with MurmurHash3 finalizer (`src/color-utils.ts:64-77`).
- Assignment: `selectPaletteIndexWithLoadBalancing` (`src/color-utils.ts:447-499`) — start at `hash % size`, walk to globally least-used index, secondary-hash tiebreaker. Global, not page-aware.
- Variants: `applyAggressiveVariant` (`src/color-utils.ts:329-396`) — usage-count hue fan (±15°/use, cap 60°), ±10° noise, S/L clamped to per-theme settings ranges (defaults: dark S70–90 L60–75; light S70–90 L35–45).
- **Collision handling (per-page repair)**: `src/page-repair.ts` — walk unique targets in document order; if a target's base sits under the ΔE00 floor vs an already-assigned color, shift to nearest variant from a per-base ladder (hue rotations ±12…60°, lightness ±0.12/±0.24; `page-repair.ts:49-50`). Floor default 12, clamp 6–20 (`page-repair.ts:27-28`). Exhausted ladders → deterministic O(1) round-robin (~45 ms/1000 targets). Display-only variants; caches keep base colors. Known limit: LP repairs only the visible viewport (shade can flip while scrolling dense pages); reading view repairs whole page.
- **ΔE00 constraints** (`research/perceptual-link-color-distinctness-2026-12-05.md`): floor ≥10, target 12–15 for adjacent text; text runs ~0.4° subtend → size-penalized regime. Two palettes fail the floor today: **nord 6.9, perceptual_no_neon 9.3**. Birthday math: 8 buckets + 10 links ⇒ ~100% pages have a duplicate — palette size is not the fix, assignment/repair is.
- Light/dark: separate palette arrays + separate S/L range settings; `darkModeRevision` folded into cache keys (`src/color-utils.ts:509-519`); `css-change` handler wipes caches (`src/main.ts:832-854`).
- **Crucial identity fact: colors key on cleaned link TEXT** (`trim().toLowerCase()`, prefix-stripped per `ignorePrefix`), **not on resolved target path**. Two aliases of the same file already share a color; two different files with the same name in different folders also share a color. Any indicator keyed on the *target file* would be a NEW identity dimension that diverges from the color identity.

## C. Existing metadata access — **NONE**

- `grep metadataCache|getFileCache|frontmatter|getFirstLinkpathDest|resolveLinkpath` over `src/` → **zero hits**. `TFile` appears only for open-file iteration (precompute, `src/main.ts:247, 384, 404, 1181…`). The plugin never resolves a link to its target and never reads frontmatter.
- What exists for a future feature:
  - Generic `LRUCache<K,V>` (`src/lru-cache.ts`, 144 lines) — used for colors, palette indices, variant ladders.
  - `LimitedSet` (`src/performance-config.ts:336-388`).
  - Color-revision memo discipline: `getTargetColorMap()` memoized behind `getColorRevision()` (`src/main.ts:653-693`) — the pattern to copy for a link→indicator memo.
  - `app.metadataCache.getFirstLinkpathDest(linkText, sourcePath)` and `getFileCache(file).frontmatter` would have to be **added from scratch** (Supercharged Links' approach, see research/supercharged-links §1.4).
- Mobile hazard (research/supercharged-links §3.9): metadata index may not be ready at mobile cold start → indicator lookup needs a deterministic fallback (e.g. "unknown" glyph or none), and a `metadataCache.on("changed")` listener would be a new refresh trigger (SL debounces it 500 ms).
- Source-path context: the CM6 path has no `editorInfoField` usage; a `getFirstLinkpathDest(cleaned, sourcePath)` call would need the owning file — SL reads it from `view.state.field(editorInfoField)`.

## D. Performance & compat constraints (what NOT to do)

From `research/supercharged-links-mobile-live-preview-findings.md` + `research/obsidian-editor-compat-2024-2026.md` + `src/performance-config.ts`:

1. **Don't rely on doc/viewport-only rebuilds** — CM6 parses ~3000 chars at init (`InitViewport`); background parse completion is neither. Already fixed here via the `treeChanged` term + parse-retry; keep both when touching `update()`.
2. **Don't fight `a.cm-underline` with plain color** — LP link text lives in a nested anchor with its own color declaration; only inherited custom properties + the existing `styles.css:353-361` inherit rules win. New indicator CSS must ride the same mechanism (custom props or styling the mark span itself), not the anchor.
3. **Don't bundle `@codemirror/*`** — keep external; runtime CM is whatever Obsidian ships (bumped repeatedly 2024–2026).
4. **Don't call `workspace.updateOptions()` per keystroke** — documented expensive; only on settings change / theme change (current usage is already event-driven).
5. **`Decoration.widget` costs more than `Decoration.mark`** — widgets create DOM per instance and SL's after-widget had a flush bug (#289 second bug). Prefer mark attributes + CSS `::before/::after` (pseudo-elements on the mark class) over widgets for glyphs; reserve widgets for content that CSS can't render.
6. **Mobile deferred views (1.7.2+)**: background leaves are `DeferredView` with no editor — never crawl `leaf.view.editor.cm` unguarded; skip `leaf.isDeferred` / `await loadIfDeferred()`.
7. **`visibleRanges` can be empty while view is hidden/unmeasured** — plugin warns (`src/main.ts:1445-1447`) but doesn't recover; an indicator feature should not assume every visible link got decorated.
8. **iOS cascade differs from desktop** (`app.css` mobile-scoped rules; `.is-mobile/.is-phone/.is-ios`); WebKit needs `style.setProperty(..., "important")` and whitespace-free inline styles (already the convention, `src/main.ts:1602-1609`). `styles.css:387-391` has speculative `will-change` hacks — don't add more cargo-cult CSS.
9. **`Prec` ordering decides span nesting** — ours is bare; SL uses `Prec.lowest`. If a widget/second mark is added, nesting relative to `cm-hmd-internal-link`/`cm-underline` changes; test both ends before settling.
10. **Perf tiers** (`src/performance-config.ts:77-135`): cache 2000–8000 entries, precompute cooldown 10–45 s, mobile debounce 100–250 ms, ≤4 concurrent precomputes. Budgets: per-link color lookup p50 ≈ 0.63 µs warm (`research/perf-public-api-cost-2026-11-29.md`); whole-page ΔE pass ≈ 0.1 µs; repair pass ≈ 80 µs. A per-link metadata-cache lookup is orders of magnitude heavier than a hash — it must be LRU-cached and metadata-event-invalidated, not recomputed per decoration build.
11. **Peer-facing revision discipline**: anything that changes rendered output outside the color caches must still flow through `bumpColorRevision()` / `getColorRevision()` consumers or be rebuilt by the existing predicates (see `src/main.ts:555-564` doc comment).
12. LP repair is viewport-scoped (shade flipping on dense pages) — an indicator driven by the same per-page repair pass inherits the same limitation.

## E. Settings conventions

- Pure data (`src/settings-data.ts`, no Obsidian imports, unit-testable): add the field to `LinkColorSettings` (line 417) + `DEFAULT_SETTINGS` (line 443). Load merges `DEFAULT_SETTINGS` over `loadData()`; stale keys are stripped explicitly in `loadSettings()` (`src/main.ts:1115-1129`) — follow that pattern for future migrations.
- UI (`src/settings.ts`): grouped under `new Setting(containerEl).setName("Group").setHeading()` headings; toggles = `.addToggle(...)` → mutate `plugin.settings.X` → `await plugin.saveSettings()`. `saveSettings()` (`src/main.ts:1131-1137`) persists, calls `workspace.updateOptions()`, recolors reading views, emits the recolor event. A new opt-in indicator toggle fits as a new heading ("Indicators") with a master toggle + style dropdown; note `saveSettings` alone does NOT force the CM6 rebuild — `forceViewUpdate()` is needed for LP if the decoration shape (not just style string) changes (precedent: reroll command, `src/main.ts:763-774`).
- If indicators change the extension's decoration output shape, prefer registering the editor extension as an **array** and mutating + `updateOptions()` (documented reconfigure path; current code registers a single extension, `src/main.ts:751-752`).

## F. File sizes & where a feature module slots in

Rule: files stay under 500 lines.

| File | Lines | Status |
|---|---|---|
| `src/main.ts` | 1609 | **Already over** — do not add feature code here |
| `src/color-utils.ts` | 518 | Slightly over |
| `styles.css` | 682 | CSS, already large |
| `src/settings-data.ts` | 463 | Near limit |
| `src/performance-config.ts` | 463 | Near limit |
| `src/color-core.ts` | 362 | OK |
| `src/settings.ts` | 386 | OK |
| `src/logger.ts` | 384 | OK |
| `src/public-api.ts` | 262 | OK |
| `src/ui/collision-modal.ts` | 286 | OK |
| `src/color-distance.ts` | 198 | OK |
| `src/page-repair.ts` | 187 | OK |
| `src/phonetic.ts` | 187 | OK |
| `src/lru-cache.ts` | 144 | OK |
| `src/debug-mobile.ts` | 135 | OK |
| `src/collision-stats.ts` | 119 | OK |

Recommended shape for the new feature (mirrors `page-repair.ts` precedent):

- **`src/indicators.ts`** (new, pure, no Obsidian imports in the core logic): indicator-kind resolution + an LRU cache of link-text/keys → indicator descriptor; `resetIndicatorState()` called from `resetColorState()`, `onunload()`, `css-change`, and hash-mode-change wipe (`src/main.ts:1315-1324`).
- Metadata adapter (the only Obsidian-touching part, e.g. `src/indicators-metadata.ts` or injected resolver fn, so the pure core stays testable): `getFirstLinkpathDest` + `getFileCache().frontmatter` + LRU + debounced `metadataCache.on("changed")` invalidation.
- Hook: extend the `Decoration.mark` at `src/main.ts:1560-1573` (add class/attrs from the indicator descriptor) and the `<a>` loop at `src/main.ts:124-136` (reading view); CSS via new classes scoped like the existing `.consistent-link-*` rules (`styles.css:315-361`), pseudo-elements preferred over widget DOM.
- Tests: `test/indicators.test.ts` next to `test/page-repair.test.ts` (vitest; 106/106 currently pass; `obsidian-mock.ts` exists). Bench: `vitest.bench.config.ts`.
- Release discipline (BLUEPRINT.md/AGENTS.md): tiny atomic commits with prefixes, `bash sendToNovelVault.sh` after committing and before any release, blueprint-keeper update at session end, log entries newest-first in BLUEPRINT.md.

## G. Ideation-relevant facts (distilled)

- The plugin's identity primitive is **link text hash → palette slot**; it has no concept of *which file* a link points at. "Gender/type markers from frontmatter" is therefore a new identity layer, not an extension of the existing one — decide whether indicators key on resolved target (needs metadataCache infra + unresolved-link fallback) or stay text-derived (zero new infra, but no metadata semantics).
- Palette slots are 7–8; per-page repair already provides up to ~11 extra distinguishable shade variants per base (ladder). So color+shade space is roughly 8×12 before indicators add anything; indicators are most valuable as a **CVD-independent / second channel** (the research memo explicitly notes hue collapses under deuteranopia and lightness is the only preserved axis).
- Pseudo-element glyphs via CSS on the existing mark classes are the lowest-risk insertion; `Decoration.widget` is the SL precedent but heavier and bug-prone (flush hazards).
- Known unresolved gaps to design around: LP viewport-scoped repair, mobile metadata-index cold start, deferred views, `visibleRanges` degeneracy.
