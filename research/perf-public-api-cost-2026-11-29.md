# Performance measurement: public color API call cost (`getColorForLinkText`)

Date: 2026-11-29
Scope: cost of one call to the new plugin-level public API `getColorForLinkText` (added `aa2746f`, Phase 1 of the link-colorer ↔ various-complements color-match plan). Benchmark-only: added `test/api-perf.bench.test.ts`, `vitest.bench.config.ts`, and a `*.bench.test.ts` exclusion in `vitest.config.ts`. No changes to `src/`.
Method: vitest bench (excluded from `npm test`) driving the real `LinkColorPlugin` through the `obsidian` → `test/obsidian-mock.ts` alias, constructed exactly like `test/plugin-api.test.ts` (`onload` against a handler-capture app mock, dark theme, 0-file mock vault → tier "small", LRU capacity 2000). Timing: per-call `performance.now()` samples (distribution) plus an unbroken uninstrumented pass (overhead-free mean), n = 10,000 calls over 100 distinct link texts, after 2,000 JIT warmup calls. Memory: `process.memoryUsage().heapUsed` deltas around isolated constructions under `node --expose-gc`, 5 probes each, median and range reported — the same method various-complements used in `research/performance-measurement-2026-10-28.md` (which notes `node --expose-gc` is required for its memory sections and measured **510 B/entry** end-to-end for its rank-cache entries).

---

## TL;DR

- **Warm cache hit: p50 ≈ 0.63 µs, p95 ≈ 0.88 µs** per call.
- **Cold prediction path (cache miss, zero-write): p50 ≈ 1.46–1.54 µs, p95 ≈ 1.6–1.75 µs** per call.
- At the intended call volume — once per **final suggestion candidate** per keystroke (5–50 candidates) — either path costs **≈ 3–75 µs per keystroke**: noise against any 60 Hz frame budget (16.7 ms).
- Caveat: if a peer calls it for *every judged candidate* (various-complements judges ≈ 9,296 candidates on some keystrokes), the cold path costs **≈ 14 ms per pass** — keep the call on the shortlist stage, not the judge stage.
- **Memory:** a pinned full LRU entry (incl. the cache-key string the plugin retains) costs **≈ 450 B/entry** in `textColorMap` and **≈ 445 B/entry** in `linkPaletteIndexMap`; the pure Map slot floor is **64 B/entry** (preexisting keys). A peer-side 2,000-entry text→color Map costs **≈ 98 B/entry** with fresh keys, **64 B/entry** when the text strings already exist as candidates.
- Zero-write contract verified: after 12,000 cold-path calls, `textColorMap`, `linkPaletteIndexMap`, and `colorUsageMap` all still hold 0 entries.
- One contract-relevant observation below: **the uncached prediction color diverged from the later rendered color for 100/100 probe texts.**
- **Same-day follow-up (§9): `getTargetColorMap()` is now memoized behind `getColorRevision()` — hit p50 ≈ 42 ns vs ≈ 0.39 ms rebuild at a 2,000-entry cache (~10,000×), so the peer's once-per-keystroke-pass read of the map (it does not poll or diff the revision) is effectively free.**

---

## 1. Environment

| | |
|---|---|
| HEAD | `aa2746f` (TEST: pin plugin color primitive API contracts) |
| Node / vitest | v25.6.1 / 4.1.5 |
| Machine | Apple M1 Ultra (macOS) |
| Theme / settings | dark stub, defaults (`strict-full`, `vibrant`, `ignorePrefix: true`) |
| Vault tier in mock | 0 files → small → LRU capacity 2000 |

## 2. Timing

Warm: the 100 texts were pinned first via the repo's own precompute path, `getColor(text, plugin.settings, true)` (identical to how `plugin-api.test.ts` establishes cache-hit equality). Cold: fresh plugin state, caches empty (~0 entries), texts never pinned, warmup on separate texts.

5 runs; µs per call, n = 10,000:

| Run | warm p50 | warm p95 | warm mean | warm instr.-free mean | cold p50 | cold p95 | cold mean | cold instr.-free mean |
|---|---|---|---|---|---|---|---|---|
| 1 | 0.625 | 0.875 | 0.855 | 0.585 | 1.500 | 1.708 | 1.586 | 1.410 |
| 2 | 0.625 | 0.833 | 0.815 | 0.593 | 1.542 | 1.750 | 1.654 | 1.478 |
| 3 | 0.625 | 0.875 | 0.828 | 0.615 | 1.458 | 1.625 | 1.520 | 1.346 |
| 4 | 0.666 | 0.875 | 0.828 | 0.577 | 1.500 | 1.667 | 1.565 | 1.418 |
| 5 | 0.625 | 0.792 | 0.766 | 0.581 | 1.458 | 1.625 | 1.519 | 1.330 |

Warm p99 ≈ 2.4–3.1 µs (GC jitter in isolated samples); the instrument-free mean (0.58 µs warm, 1.35–1.48 µs cold) brackets what hot, JIT-opted code actually pays. Per-call samples include `performance.now()` overhead (~40–80 ns), visible as warm-mean slightly above the instrument-free mean.

Path anatomy (from source read, explains the 2.4× gap): both paths prefix-strip + trim + lowercase + build the cache-key string; the warm path then does two LRU `Map` lookups (get + has), the cold path additionally hashes (`hashStrictFull` + variant hash) and runs `applyAggressiveVariant` (HSL math).

## 3. Zero-write contract verification

Before warmup, after warmup (2,000 calls on separate texts), and immediately after the 10,000-call timed loop: `expect(textColorMap.size).toBe(0)` ✓, `expect(linkPaletteIndexMap.size).toBe(0)` ✓, `expect(colorUsageMap.size).toBe(0)` ✓ (runs 1–5). The informational prediction-vs-render probe at the end deliberately pin colors via the writing rendering path and is excluded from the contract check.

## 4. Prediction vs rendered color: 100/100 diverged

`getColorForLink` on a miss returns `hash % paletteSize` (`computeColorWithoutCaching`), described in the API docs as matching "what Live Preview will paint first". Measured: for 100 fresh probe texts (dark, vibrant, empty usage map), the prediction equaled the color `getColor` pins **0 times out of 100**.

Mechanism (`color-utils.ts`): the rendering path selects the palette index via `selectPaletteIndexWithLoadBalancing`, which scans from `hash % paletteSize` toward the **least-used** candidate and breaks ties with a secondary hash — with an empty usage map all indices tie, so the tiebreaker (not `hash % paletteSize`) decides. The two paths share the same hash, not necessarily the same index.

Peer implication (various-complements): `getColorForLinkText` results for **uncolored** links are a same-hash guess, not a guaranteed first-paint match; for **colored** links they are exact. The safe pattern is the one the plan already prescribes: pull exact colors from `getTargetColorMap()` (rebuilt when `getColorRevision()` changes), call `getColorForLinkText` only as a fallback for texts not in that map, and accept that the color may differ from the eventual paint for such links.

## 5. Memory

Isolated construction of 2,000-entry structures, `gc()` before each baseline; `heapUsed` delta ÷ entry count; 5 probes (median, range):

| Structure | B/entry (median) | Range |
|---|---|---|
| `textColorMap` LRU `<string,string>`, incl. `buildCacheKey` key strings (`${palette}-dark-r0-${seed}-${range}-strict-full-<cleaned>`, ~100 chars) | **450** | 442–659 |
| `linkPaletteIndexMap` LRU `<string,number>`, incl. same key strings | **447** | 440–583 |
| plain `Map<string,string>` text→color, fresh ~30-char keys | **98** | 96–201 |
| plain `Map<string,string>` text→color, preexisting keys (candidate strings a peer already holds) | **64** | 64–80 |

Reading the numbers honestly: the two LRU figures are *end-to-end per-pin allocations* — they include the key string the cache retains (~34 B per 30-char fresh key by the plain-Map comparison; ~120 B for the 100-char cache key), the Map slot itself (64 B/entry floor), and the transient strings `buildCacheKey`/number-toString allocates per key, which production also allocates on every render-path pin (in the bench's codegen state the concat chain inflated probe noise to the 442–659 ranges). A stable floor is the 64 B/entry slot cost; the worst-case retained budget at the tier cap (2,000 entries × the two LRU maps) is on the order of **≤ 2 MB** retained using even the highest observed medians — same order of magnitude as various-complements' measured 510 B/entry for its much fatter rank entries, and bounded by the LRU caps, so no unbounded growth concern from the API itself.

## 6. Cost model for the peer plugin

Per keystroke totals (p50 values, this machine):

| Candidates passed per keystroke | warm (0.63 µs) | cold (1.5 µs) |
|---|---|---|
| 5 | 3 µs | 8 µs |
| 50 | 32 µs | 75 µs |
| 500 | 315 µs | 750 µs |
| 9,296 (full judge pass) | 5.9 ms | **14 ms** |

Conclusion: the primitive is cheap enough for the planned use (colorize the final suggestion list, mixed warm/cold). It is NOT cheap enough to sprinkle across the 9k-candidate judge stage.

## 7. Reproduce

```sh
cd /Users/caffae/Notes/TestPlugin/.obsidian/plugins/links-coloring
NODE_OPTIONS="--expose-gc" npx vitest run --disable-console-intercept --config vitest.bench.config.ts
# default suite stays fast and excludes the bench:
npm test
```

`--expose-gc` only affects the memory test; without it that test self-skips (`it.skipIf(!hasGc)`).

## 8. Files changed, honest gaps

Files: `test/api-perf.bench.test.ts` (new), `vitest.bench.config.ts` (new), `vitest.config.ts` (exclude `test/**/*.bench.test.ts`). No `src/` changes. (`npx eslint test/` reports the same pre-existing "not found by the project service" parsing error on the new file that it already reports on `test/plugin-api.test.ts` — tsconfig covers `src/**` only; not introduced by this change.)

Gaps: measured on Node/V8, not inside Obsidian's Electron runtime (same runtime class as the plugin's own test env; absolute numbers could shift a bit, the warm/cold ratio and contract behavior should not). The divergence observation is for the default dark/vibrant settings; other palettes/modes were not probed. The memory upper-bound figures include key-construction transients, which is the honest production behavior but makes them a ceiling, not a retained-only measurement.

## 9. Same-day follow-up: `getTargetColorMap()` memoization (2026-11-29)

Problem: the peer (various-complements) reads `plugin.getTargetColorMap()` once per keystroke pass and **never reads `getColorRevision()` itself** — each pass just needs the current map in hand. The pre-memo implementation rebuilt a fresh Map from the color caches on **every** call — O(cache size) even when nothing changed — so one O(cache) rebuild was added to every pass. At the small-tier cap (2,000-entry LRU) that is ~0.4 ms per keystroke pass of redundant rebuild work; the memo removes that one rebuild per pass.

Change (commit `71c58ae`, FEAT): the plugin-level `getTargetColorMap()` memoizes the built Map behind the revision counter:

- Hit path: constant revision + memo size equal to the **live** `textColorMap.size` → returns the **same cached Map instance**, O(1) (integer compares; no rebuild).
- Miss path: any revision bump rebuilds once, stores, and hands out the new instance.
- Caller-mutation guard: the hit path compares the memo's size against the live cache size, so a consumer that added/removed entries on the shared (read-only-by-contract) instance — and any bare cache clear/growth that skipped its revision bump — gets a fresh rebuild instead. Not detected by any size compare: same-size value overwrites (out of contract) and same-size at-cap LRU eviction swaps (content self-heals at the next bump). A cache holding generation duplicates or incomplete entries builds a map smaller than the live cache, so the memo then rebuilds on every call until clear/eviction — an extra-cost state, never a wrong map.
- Revision completeness: every site that can change the map now bumps at most once per top-level operation (not per link): reading-view/Dataview `colorLinksInElement` and the typing-path `buildDecorations` completed-link recording (conditionally on actual cache-membership change, i.e. LRU size deltas — these run per rendered section/decoration build); a hash-mode change bumps beside its full cache wipe; css-change and reroll/reset stay unconditional; the two precompute runs bump **only when the run pinned new colors** — an all-cache-hit run would otherwise force peers into one needless 0.39 ms rebuild (the run loop is synchronous, so the pre/post size delta measures exactly that run). Existing pins unchanged and passing: css-change and reroll/reset are exactly +1 in the contract tests.

Bench (new scenario in `test/api-perf.bench.test.ts`, same machine/method as §2, 2,000-entry cache filled via the pin path, n = 10,000 memo calls):

| Path | Cost |
|---|---|
| Memo hit (constant revision), p50 / p95 | **0.042 µs / 0.084 µs** |
| Memo hit, uninstrumented mean | **0.017 µs** |
| Rebuild-once (first call after build, cold JIT) | 1.16 ms |
| Direct `buildTargetColorMap()` rebuild median (50 samples) | **0.39 ms** |

Per keystroke pass the peer pays ~0.02–0.08 µs for its once-per-pass `getTargetColorMap()` read vs ~0.39 ms under the old per-call rebuild — ~5,000–20,000× cheaper, i.e. noise even at judge-stage polling rates. Retained memory: the memo holds **one text→color Map, ≈96 B/entry → ~190 KB at the 2,000-entry (small tier) cap and ~770 KB at the 8,000-entry (largest perf-config tier) cap** — the price of dropping one O(cache) rebuild from every pass.

Honest caveats: the "rebuilt-once" figure includes cold-JIT work (steady-state rebuild cost is the 0.39 ms direct-build median). Conditional bumps detect membership changes via LRU size deltas; an eviction swap at exactly full capacity leaves total size unchanged and is not bumped (and not memo-detected) — self-heals at the next bump (e.g. the next pinning precompute) and only delays peer visibility of that swap. All-cache-hit precompute runs never bump; that is intended: the map's content is unchanged. In production a css-change now yields 1 direct bump + precompute/recolor bumps (the contract tests pin exactly +1 in their mock environment where no file is active and no panes render); the semantic guarantee is "≥1 bump per mutating operation", which is what peers need to converge on the post-change map.
