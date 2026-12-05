# Perceptual colour differentiation for hash-assigned wiki-link colours

Date: 2026-12-05
Brief: an Obsidian plugin colours wiki-links deterministically by target note name; the user must
visually distinguish *different* links that appear close together on the same rendered page. Colours
are stable per note, so the algorithm cannot see page context. Question: what minimum perceptual
distance is needed, what distance metric to use, how bad is hash→hue, how do other tools solve it,
does varying L/C help, and is per-render distance checking affordable.

Status: new file. Complements `collision-stats-bug.md` (data lifecycle of the collision stats) and
`perf-public-api-cost-2026-11-29.md` (cost of `getColorForLinkText`). This file is about the
*colour-assignment algorithm*, not the stats plumbing.

---

## TL;DR / answers

1. **Minimum ΔE for adjacent coloured text: use CIEDE2000 ΔE00 ≥ 10 as a hard floor, 12–15 as the
   target.** No standard specifies this for *text runs*; every usable number is extrapolated from
   symbol/search-target work. The defensible chain: Palettailor hard-constrains every palette pair to
   **ΔE00 ≥ 10** "so that each pair of colors can be distinguished" (Lu et al. 2021); FAA ATC guidance
   requires size-corrected **ΔE*uv ≥ 28** for small colour-coded targets and notes the common simpler
   criterion is **≥ 20** (Carter 1989); MIL-STD-1472H requires set members to differ by **≥ 20 ΔE**
   (CIE L\*u\*v\*). A 2014 crowdsourced size model puts 50 %-detection of a 0.33° patch at ΔE*ab ≈ 11
   (vs ≈ 6 at 2°). 14–16 px link text at 50 cm subtends ≈ 0.4–0.5°, i.e. squarely in the
   size-penalised regime. ΔE00 ≈ 2 is the JND — necessary but nowhere near sufficient.
2. **Use OKLab/OKLCH with ΔE_OK (Euclidean) for the *search*, and CIEDE2000 for the *acceptance
   test*.** ΔE_OK is cheap and monotone with perception; CIEDE2000 still predicts *discrimination*
   better (STRESS 29.13 vs 47.35 on COMBVD). Hue-only distance is a bad proxy for three measurable
   reasons (§3).
3. **Hash→bucket is not fixable by palette size.** With 8 buckets and 10 distinct links on a page,
   P(≥1 duplicated colour) = **100 %**; with a 24-colour ΔE00 ≥ 10 palette it is still **88.8 %**;
   with 64 it is 52 %. Even K = 144 leaves 27 %. The fix must be in assignment, not palette.
4. **Almost nobody does render-context-aware assignment.** Grafana offers exactly the two losing
   options ("Classic palette" = order-based/unstable; "by series name" = stable/collision-prone).
   D3/Plotly/matplotlib cycle a fixed list. Terminal `LS_COLORS` is a static glob→colour table —
   and notably its maintainers *hand-tune adjacency* ("for files that usually end up next to each
   other, like html, css and js, try to pick colors that fit in nicely together"). The one principled
   exception is **Palettailor** (spatial-proximity-weighted simulated annealing). No Obsidian plugin
   does it: Supercharged Links = metadata→fixed style, Colored Tags Wrangler = manual per-tag,
   Link Colorer = hash + global load balancing.
5. **Varying L and C roughly doubles-to-triples the usable colour count.** Measured (greedy
   maximin over a real sRGB-gamut OKLCH grid, ΔE00 constraint): 1 lightness plane → **24** colours
   at ΔE00 ≥ 10; 2 planes → **51**; 3 → **67**; 4 → **90**. At ΔE00 ≥ 15: 13 / 25 / 33 / 41. At
   ΔE00 ≥ 20: 8 / 15 / 17 / 20. The classic "8–12 categorical" claim is about *reliable naming /
   recall*, and it is a real ceiling for hue-only palettes at one lightness.
6. **Per-render distance checking is free.** Measured on this machine: hand-rolled hex→OKLab 117 ns
   (dominated by `parseInt`; cache it per palette entry and it is zero per render), ΔE_OK 8.2 ns,
   45-pair scan over 10 precomputed OKLab triples **0.099 µs**, full CIEDE2000 151.6 ns/op. A
   repair loop of 10 links × 24 variants × 45 pairs is ≈ 80 µs — 0.5 % of a 16.7 ms frame.

---

## 1. What minimum perceptual distance is needed?

### 1.1 The numbers that actually exist

| Source | Quantity | Number |
|---|---|---|
| Sharma/Wu/Dalal, CIEDE2000 | JND (average observer, side-by-side patches) | **ΔE00 ≈ 2.3** (2 in CSS Color 4) |
| Palettailor (Lu et al. 2021, IEEE TVCG) | hard constraint on *every* palette pair | **ΔE00 ≥ 10** |
| MIL-STD-1472H §5.17.25.16.2 | colours in a set must differ by | **≥ 20 ΔE** (CIE L\*u\*v\*) |
| FAA ATC standard (Carter 1989) | small colour-coded search targets, size-corrected | **ΔE*uv-sc ≥ 28** |
| FAA ATC standard, "simpler equation" | commonly used criterion | **≥ 20** |
| Carter & Carter 1981/82 | large patches, reliably distinguished | **≈ 40 CIE L\*u\*v\*** |
| Stone 2014 / CIC size model | 50 %-detection, 2° patch | **ΔE*ab ≈ 5–6** |
| Stone 2014 / CIC size model | 50 %-detection, 0.33° patch | **ΔE*ab ≈ 11** |

Notes that matter for honesty:

- **ΔE00 numbers are not comparable to ΔE76/ΔE*uv numbers.** Saturated blues 30° apart can be 16.6 in
  ΔE76 and 2.6 in ΔE00. Always state the formula. (https://colouriser.app/learn/how-different-two-colours-need-to-be/)
- The "ΔE < 1 invisible / 1–2 close observation / 2–10 at a glance" table that circulates everywhere
  traces to a single developer's personal page (Zachary Schuessler's "Delta E 101"), which itself says
  it "does not come from an authority source". Widely-copied, weakly-sourced. Same page documents a
  15× disagreement across published JND estimates (0.2 → 3).
- CIEDE2000 was built for **2°+ patches, touching, 1000 lux, normal colour vision, plain grey
  surround**. Link text violates all of it. Treat ΔE as a *ranking* device and a *lower bound* on
  distinguishability, then eyeball it.
- ΔE ignores **simultaneous contrast** and context. A ΔE of 10 is a floor for "these are different
  colours", not "a user will never confuse these two link targets".

### 1.2 Why text runs are the hard case: size

Carter's work is the quantitative basis for "small = need more ΔE":

- FAA: "Color discrimination and recognition become progressively more difficult as the angle the
  stimulus subtends ... shrinks below 1 degree ... it tends to appear less saturated", more so for
  blue-dominant colours ("small-field tritanopia").
  (https://rosap.ntl.bts.gov/view/dot/92012)
- Carter 1988, "Color coding for rapid location of small symbols": colours of small symbols
  (< 30′) are less distinct than 1° and 2° symbols.
  (https://onlinelibrary.wiley.com/doi/10.1002/col.5080130407)
- Stone 2012, "In Color Perception, Size Matters": "color alone cannot reliably label items as small
  as the individual dots, even for as few as five categories."
  (https://bildungsportal.sachsen.de/opal/auth/RepositoryEntry/24886575107/CourseNode/101982990579979/stone2012.pdf)
- Stone et al. 2014, CIC: ND(50, s) ≈ C + K/s; the required CIELAB step goes from ≈ 5–6 (2°) to
  ≈ 11 (0.33°) for only **50 %** of observers. For "reliably" (not 50/50) you must go higher.
  (https://doi.org/10.2352/cic.2014.22.1.art00045)

Arithmetic for this plugin: 14 px at 96 dpi = 3.7 mm; at a 50 cm viewing distance that is
≈ 0.42°; a 10 px x-height is ≈ 0.30°. So link text sits between the 0.33° and 0.5° rows above —
the worst part of the curve.

### 1.3 Recommended threshold for this plugin

- **Hard floor: ΔE00 ≥ 10** between any two link colours that can be co-visible (this is exactly
  Palettailor's constraint, and it is the number the HCI/viz literature actually uses for
  "distinguishable at a glance").
- **Target: ΔE00 ≥ 12–15** for pairs that are *physically adjacent on screen* (same line, adjacent
  list items). Rationale: 10 is calibrated for 2°-ish chart marks; text is ~4× smaller in linear
  extent, and the 2014 model says the requirement roughly doubles from 2° to 0.33°.
- **Do not** use ΔE00 ≥ 20–28 as the in-page floor: at 8 hues you cannot satisfy it (measured: only
  8 colours reach ΔE00 ≥ 20 in a single lightness plane — see §5), so you would be forced into
  either palette explosion or unacceptable readability. Reserve ≥ 20 for "these two must never be
  confused" cases (e.g. a red-team/blue-team distinction), not for "these are two different notes".
- **WCAG note:** SC 1.4.11 Non-text Contrast (3:1 against adjacent colours) applies to UI components
  and graphical objects, not to two text runs of the same kind. Link-vs-link distinguishability is
  genuinely unregulated by WCAG; link-vs-background legibility is a separate, already-solved problem
  in this plugin.

---

## 2. OKLCH / CIELAB uniformity, and why hue-only distance is a bad proxy

### 2.1 Why perceptually uniform spaces matter here

The whole point of the plugin is "pick colours that look far apart". RGB/HSL distance is unrelated to
that: "the same numeric step is a glaring change in one part of the space and invisible in another,
and the greens get far more room than the blues."
(https://colortable.org/compare/)

OKLab is the best cheap option because **ΔE_OK is a plain Euclidean distance** — no trig, no
chroma-dependent weighting — precisely because Oklab's coordinates were fit to be perceptually
orthogonal:

- "Because Oklab does not suffer from the hue linearity, hue uniformity, and chroma non-linearities
  of CIE Lab, the color difference metric does not need to correct for them and so ΔEOK is simply the
  Euclidean distance in Oklab color space." (https://www.w3.org/TR/css-color-4/#color-difference-OK)
- CSS Color 4 also notes "one JND is [2] in CIELAB with ΔE2000; because Lightness in Oklab is 0–1,
  using deltaEOK, one JND is 100 times smaller" → **ΔE_OK JND ≈ 0.02**.
  (https://www.w3.org/TR/css-color-4/#GMA-Binary-local-MINDE)
- Oklab was fit on CAM16-generated lightness/chroma pairs + Ebner–Fairchild hue data; Ottosson
  himself notes the lightness/chroma data is model-generated, not measured.
  (https://bottosson.github.io/posts/oklab/, https://raphlinus.github.io/color/2021/01/18/oklab-critique.html)

**Caveat worth knowing:** Oklab optimises *appearance* uniformity, not *discrimination* uniformity.
On the COMBVD observer dataset Oklab's STRESS is 47.35 vs CIEDE2000's 29.13 — Oklab is substantially
worse at predicting how different two colours *look*.
(https://arxiv.org/html/2606.05255v1) That is fine for a distance to *optimise against*, and a reason
to *verify* with CIEDE2000.

### 2.2 Hue-only distance is a poor proxy — three concrete reasons

**(a) At fixed L, achievable chroma varies wildly by hue.** Measured max sRGB chroma at fixed OKLCH
lightness (binary search in gamut, this machine):

| L | h=30° | 70° | 110° | 150° | 200° | 264° | 300° | 330° |
|---|---|---|---|---|---|---|---|---|
| 0.55 | 0.221 | 0.119 | 0.120 | 0.152 | 0.094 | 0.248 | 0.294 | 0.251 |
| 0.70 | 0.192 | 0.152 | 0.153 | 0.193 | 0.119 | 0.156 | 0.186 | 0.314 |
| 0.80 | 0.115 | 0.162 | 0.175 | 0.220 | 0.136 | 0.100 | 0.119 | 0.187 |

A 2.6–3× spread. At L = 0.70, C = 0.15 the hue wheel is **unreachable for 10 of 36 sampled hues**
(80°–230°) — you cannot build a "constant L, constant C, evenly spaced hue" palette at all. At
L = 0.80 it is unreachable for 22 of 36. Any "space the hues evenly" scheme silently becomes
"space them evenly and clip the chroma", which destroys the spacing.

**(b) ΔE shrinks with chroma at fixed hue gap.** For equal chroma, the chord is
`ΔE_OK = 2·C·sin(Δh/2)`. So a 30° hue gap is:

| C | 30° gap → ΔE_OK | 10° gap → ΔE_OK |
|---|---|---|
| 0.05 (muted/greyish) | 0.026 | 0.009 |
| 0.10 | 0.052 | 0.017 |
| 0.15 | 0.078 | 0.026 |
| 0.20 | 0.104 | 0.035 |

Two hues 30° apart at C = 0.05 are **1.3 JND** apart — literally "the same colour". Two hues 10°
apart at C = 0.20 are 1.7 JND apart. Meanwhile two *identical-hue* colours with ΔL = 0.10 are
5 JND apart. Hue spacing alone tells you nothing; you must compute ΔE.

**(c) Colour-vision deficiency collapses the hue axis entirely.** At one lightness, a
deuteranope/protanope has essentially a blue–yellow axis; cyan↔pink can be "very different a\*" yet
similar in b\* and L\* and therefore confusable.
(https://old.observablehq.com/blog/crafting-data-colors, Wilke *Fundamentals of Data Visualization*
ch. 19). Lightness is the one dimension preserved under all CVDs — an independent argument for
using L, not just h.

### 2.3 Recommended metric and implementation

**Recommendation: compute everything in OKLab. ΔE_OK for search/repair; CIEDE2000 only to validate a
shipped palette (offline, or once at settings-change time).**

Library options, with measured/cited cost:

| Approach | Cost | Verdict |
|---|---|---|
| Hand-rolled OKLab (3×3 matrix + cbrt + 3×3 matrix) | 117 ns hex→OKLab incl. `parseInt`; ~0 once cached per palette entry. ΔE_OK 8.2 ns | **Recommended.** ~40 lines, no dependency, no bundle growth. |
| `culori` | cited sRGB→OKLCH ≈ 94 ns/op, OKLCH→P3 ≈ 53 ns/op; hex→OKLCH 287 ns (https://github.com/Evercoder/culori/tree/main/benchmark, https://dev.to/dkryaklin/...) | Fine but unnecessary; adds a dep to an Obsidian plugin for one function. |
| `d3-color` | no OKLab at all (d3-color is sRGB/HSL/Lab/CMYK/HCL); would force you back to CIELAB ΔE76 | **Reject.** |
| `color.js` | spec-exact but 6.5–22× slower than the optimised libs; class API especially | Reject for a render path. |
| `@texel/color` | fastest (oklch→srgb 60 ns) | Overkill; also a dependency. |
| CIEDE2000 hand-rolled | 151.6 ns/op (validated against 7 Sharma test vectors) | Use for palette validation, not per-render search. |

Implementation notes:

- Convert palette hexes to OKLab **once** at palette load, not per link. The only per-render work is
  integer/hash work plus a handful of ΔE calls.
- If you want CIEDE2000 in-tree for acceptance testing, the CSS Color 4 spec ships a reference
  implementation in JS (§20.2) — copy that, then check against the Sharma pair table.
  (https://www.w3.org/TR/css-color-4/#color-difference-2000)
- If you want a middle ground, CSS Color 4 now defines **ΔE_OK2** (scale a,b by 2) and **ΔE_OKr2**,
  which "agree significantly better with ΔE2000 while still being far less complex", and explicitly
  says "implementations which are performance-sensitive are encouraged to use ΔEOKr2". ΔE_OKr2 is
  still all-arithmetic, no trig-heavy CIEDE2000. Strong candidate if ΔE_OK proves too optimistic.
  (https://www.w3.org/TR/css-color-4/#color-difference-OK2r)

---

## 3. Hash → hue pitfalls: the birthday numbers

### 3.1 Exact-bucket collisions

If a hash maps each note name to one of K palette buckets uniformly at random, the probability that
*n* distinct links on one page have **at least one duplicated colour** is the classic birthday
formula `1 − ∏_{i<n} (K−i)/K`. Computed:

| K \ n | 5 | 6 | 8 | 10 | 12 | 16 | 20 |
|---|---|---|---|---|---|---|---|
| **8** | 79.5 % | 92.3 % | 99.8 % | 100.0 % | 100 % | 100 % | 100 % |
| **12** | 61.8 % | 77.7 % | 95.4 % | 99.6 % | 100 % | 100 % | 100 % |
| **16** | 50.0 % | 65.6 % | 87.9 % | 97.4 % | 99.7 % | 100 % | 100 % |
| **24** | 35.9 % | 49.3 % | 73.1 % | 88.8 % | 96.5 % | 99.9 % | 100 % |
| **36** | 25.2 % | 35.6 % | 56.8 % | 74.8 % | 87.3 % | 98.1 % | 99.9 % |
| **64** | 14.8 % | 21.4 % | 36.6 % | 52.3 % | 66.7 % | 87.1 % | 96.4 % |
| **90** | 10.7 % | 15.6 % | 27.4 % | 40.5 % | 53.5 % | 75.8 % | 89.8 % |
| **144** | 6.8 % | 10.0 % | 18.0 % | 27.4 % | 37.6 % | 57.9 % | 74.9 % |

Expected number of colliding pairs is simply `C(n,2)/K`:

| K \ n | 5 | 8 | 10 | 16 | 20 |
|---|---|---|---|---|---|
| 8 | 1.25 | 3.50 | 5.63 | 15.0 | 23.8 |
| 16 | 0.63 | 1.75 | 2.81 | 7.5 | 11.9 |
| 24 | 0.42 | 1.17 | 1.88 | 5.0 | 7.9 |
| 64 | 0.16 | 0.44 | 0.70 | 1.9 | 3.0 |

**This is the headline result: a hash-only scheme with 7–8 buckets produces, on average, 3.5–5.6
colliding pairs among 10 visible links, and essentially never produces a page with no duplicate.**
Going to 24 buckets — which already costs you the "nice theme palette" property — still leaves ~1.9
colliding pairs and an 89 % chance of at least one.

### 3.2 The more relevant continuous case: near-duplicates, not exact duplicates

Continuous hue (a golden-angle scheme, or hash→hue directly) removes bucket quantisation but not
proximity. Simulated (200k trials, uniform hue in [0,360)):

| n | P(min circular hue gap < 10°) | < 20° | < 30° |
|---|---|---|---|
| 5 | 44.8 % | 72.8 % | 88.4 % |
| 8 | 82.8 % | 98.4 % | 100 % |
| 10 | **94.6 %** | 99.9 % | 100 % |
| 12 | 98.8 % | 100 % | 100 % |

And a 10° hue gap is not a fixed ΔE: at C = 0.10 it is **0.017 ΔE_OK (0.9 JND)** — i.e. invisible.
So "golden angle gives unique hues" is a statement about *hue indices*, not about perception.

### 3.3 What the plugin does today (for the record)

`selectPaletteIndexWithLoadBalancing` (`src/color-utils.ts:447`) starts at `hash % paletteSize`
(7–8 entries) and walks forward to the globally least-used index, breaking ties with a secondary
hash. That is a **global** least-used rotation, not a page-aware one. Over a 14k-note vault every
bucket converges to ≈ N/K uses (counts are renormalised at 50), so the per-page draw is effectively
uniform over K — i.e. the birthday table applies as-is. It does prevent "every link is red"; it does
not prevent "two links on this line are red".

Also relevant: `perceptual_no_neon` and `nord` already contain a pair below the ΔE00 ≥ 10 floor
(see §7), so even the palette layer is not fully compliant today.

### 3.4 Known mitigation patterns and what they are worth

| Pattern | Where used | Effect on the actual problem |
|---|---|---|
| Golden-ratio hue stepping (`h = n·137.508°`) | procedural colour generation, ddnet team colours, countless StackOverflow answers (https://jonikorpi.com/golden-ratio-hues/) | Guarantees no *exact* hue repeat and low discrepancy on *index* order. Does nothing for hash-ordered input, and ignores chroma (see §2.2b). |
| Prime stride / irrational rotation on the palette index | variant of the above | Same limitation; only helps if *consecutive assignment order* correlates with visual adjacency, which it does not for hash input. |
| Fixed max-contrast sequences (Kelly 22, Glasbey, Boynton 11) | statistical graphics | Good palettes, no assignment logic. Kelly's 22 does not even satisfy Carter & Carter's ΔE ≥ 40 (only 13 of 22 do). (https://doi.org/10.18637/jss.v090.c01) |
| Greedy maximin / k-means palette construction | `distinctipy`, `iwanthue`, qualpal, `Polychrome`, Krzywinski's k-means sets | Palette-level only. Also worth noting distinctipy's own metric is a cheap weighted RGB distance, and its outputs get criticised as uneven (https://cran.r-project.org/web/packages/qualpalr/vignettes/comparisons.html). |
| Index/domain-order assignment | Grafana Classic palette, matplotlib `property_cycler`, Plotly colorway, D3 ordinal | Context-aware but **unstable**: colour depends on series order, so the same note changes colour when the page changes. Grafana's own docs concede "If the order of the field changes in your query, the color also changes." (https://grafana.com/docs/cloud/learn-and-build/visualizations/panels-visualizations/configure-standard-options/) |
| Name-stable assignment | Grafana "Classic palette (by series name)", this plugin, GitHub label random-from-16 | Stable, collision-prone. GitHub's 16-colour random list is a *worse* version of the same trap (https://gist.github.com/borekb/d61cdc45f0c92606a92b15388cf80185). |
| Hand-curated adjacency | `LS_COLORS` / `trapd00r/LS_COLORS`: "For files that usually ends up next to each other, like html, css and js, try to pick colors that fits in nicely together." (https://github.com/trapd00r/LS_COLORS) | Humans doing by hand what this plugin needs to do automatically. Good validation that adjacency is the right axis. |
| Spatial-hash partitioning of the page | — | **No production tool found that does this.** The closest principled relative is Palettailor's α-shape neighbourhood weighting (§4). |

---

## 4. How other tools solve "distinct colours for nearby items"

### Grafana — the canonical statement of the dilemma
Two built-in options, and they are exactly the two options this plugin is choosing between:

- **Classic palette** — colour assigned *by series order* (context-aware, unstable).
- **Classic palette (by series name)** — colour assigned by the *name* (stable, collision-prone).

The maintainer confirms the mechanism has never changed: "still based on series order… series 1 get
color 1, series 2 get color 2." (https://github.com/grafana/grafana/discussions/44174) The classic
palette itself is 56 hardcoded hexes that repeat in 8-hue × 7-shade families
(https://fossies.org/linux/grafana/packages/grafana-data/src/utils/namedColorsPalette.ts) — note that
even Grafana relies on *light/dark pairs of the same hue* to extend 8 hues to 56 slots. That is
exactly the L-variation strategy from §5, used in production.

### D3 / Observable / Tableau
`schemeCategory10` / `schemeTableau10` = 10. `schemeCategory20` was **removed** in d3 v5; the
criticism is precise and relevant: "The first two colors of the old category20 scale were both blue,
and when your audience thought those two things were related, that's because their visual cortex told
them they were." (https://elijahmeeks.com/archive/blog/2015_08_02_orthodoxcolor.html)
Tableau's own account of designing Tableau 10: "categorical palettes tend to contain several distinct
hues **and a range of lightness values**"; Tableau 20 = "light-dark pairs of these basic colors."
(https://www.tableau.com/blog/colors-upgrade-tableau-10-56782) Observable 10 adds the small-mark
constraint explicitly: "Big, adjacent blocks of color are easy to distinguish; it is important that
two small dots on the opposite sides of a scatter plot would read clearly, too."
(https://old.observablehq.com/blog/crafting-data-colors)

### Palettailor — the only genuinely context-aware assignment found
Lu et al., IEEE TVCG 2021. It integrates palette *creation* and *assignment* by optimising a
proximity-weighted objective:

```
E_PD = Σ_i Σ_{j∈Ω_i} ΔE00(c_i, c_j) · g(d(x_i, x_j)),  g(d) = 1/d
```
where Ω_i is an **α-shape** neighbourhood (not kNN), plus a hard constraint that every pair of
colours has ΔE00 ≥ 10, plus a "name difference" term (penalise colours people call the same word).
Solved by simulated annealing; 40 classes in < 15 s offline.
(https://arxiv.org/pdf/2009.02969, https://doi.org/10.1109/tvcg.2020.3030406)

Two design lessons transfer directly:

1. **Weight by 1/distance.** Two links in the same sentence matter far more than two links 400 px
   apart. A per-page check that treats all pairs equally over-constrains.
2. **"Name difference" is a real cost.** If two link colours are both "purple", users will describe
   them as the same even when ΔE00 is fine. For a vault with 5–10 links on a page this matters more
   than for a 40-class scatterplot.

### Obsidian plugin survey
- **Supercharged Links** — reads target note metadata, writes `data-link-*` attributes, styling comes
  from CSS/Style Settings. Per-*selector* colours, not per-note; no collision logic at all.
  (https://github.com/mdelobelle/obsidian_supercharged_links)
- **Colored Tags Wrangler** — explicit per-tag colour picker, no auto-assignment.
  (https://github.com/code-of-chaos/obsidian-colored_tags_wrangler)
- **Link Colorer / Consistent Link Colors** (this plugin) — per-target hash, global load balancing.
  (https://community.obsidian.md/plugins/link-colorer)
- No plugin found that inspects the rendered page and repairs collisions. Users' unanswered forum
  requests are all about *categories* of link ("internal vs external", "created vs uncreated"), not
  about distinctness-between-arbitrary-targets — the niche this plugin occupies is genuinely unserved.
  (https://forum.obsidian.md/t/is-it-possible-to-differentiate-colors-between-various-links-internal-external-via-https-external-but-to-own-documents/39552)

---

## 5. Does varying lightness and chroma help? How many colours are there really?

Measured directly rather than asserted. Method: build a candidate grid over the sRGB gamut in OKLCH
(hue every 4°, chroma stepped down from the gamut boundary in 8 steps, plus one neutral per L plane),
then greedily pick a maximin set subject to a pairwise CIEDE2000 constraint. (Greedy farthest-point,
not optimal, so these are *lower bounds* on the achievable count.)

| Pairwise constraint | 1 L plane (L=0.70) | 2 planes (0.60, 0.80) | 3 planes (0.50, 0.70, 0.85) | 4 planes (0.45, 0.60, 0.75, 0.88) |
|---|---|---|---|---|
| **ΔE00 ≥ 10** | **24** | **51** | **67** | **90** |
| ΔE00 ≥ 15 | 13 | 25 | 33 | 41 |
| ΔE00 ≥ 20 | 8 | 15 | 17 | 20 |

Reading it:

- **At one lightness, 8–13 reliably-distinct colours is the real ceiling** at the thresholds that
  matter (ΔE00 15–20). The classic "8–12 categorical colours" claim is therefore *correct for
  hue-only palettes*, and it is a naming/recall limit as much as a discrimination limit — Boynton's
  11 "almost never confused" colours, Derefeldt & Swartling's 24 named reliably without training,
  Green-Armytage's 26-colour alphabet read as text, Kelly's 22 of maximum contrast. The FAA document
  is refreshingly blunt that the ubiquitous "5–8 colours" limits are "reminiscent of (and possibly
  based on) Miller's (1956) classic 'magical number 7 ± 2' paper, which addressed the human span of
  absolute judgment and immediate memory" — not colour discrimination per se.
  (https://rosap.ntl.bts.gov/view/dot/92012)
- **Adding a second lightness plane roughly doubles the count (24 → 51).** Adding a third adds less
  (+16), a fourth less again (+23 but with degraded readability).
- **Practical ceiling for coloured text is much lower than 90**, because text needs contrast against
  the page background: you cannot use L = 0.30 or 0.95 runs on white/black. Realistically two planes
  (e.g. L ≈ 0.62 and L ≈ 0.78 on dark themes) gives **~16–25 usable slots**, which is a 2–3×
  improvement over 8 and enough to make 10-link pages comfortable.
- This is exactly what Grafana (8 hues × 7 shades), Tableau 20 (light-dark pairs), and Nord/Solarized
  do implicitly.

**CVD caveat, stated plainly:** lightness is preserved under protan/deutan/tritan, hue is not.
Adding L variation is *simultaneously* the best way to raise the count and the best way to stay
distinguishable for CVD. Any scheme that only rotates hue should be treated as unshipped for
accessibility purposes.

---

## 6. Performance: is per-render distance checking affordable?

Measured on this machine (Node 25, Apple Silicon), hand-rolled, no library:

| Operation | Cost |
|---|---|
| hex → OKLab (incl. `parseInt` + 3 `cbrt`) | 117 ns — dominated by string parsing; **cache per palette entry** |
| ΔE_OK (Euclidean in OKLab) | **8.2 ns** |
| CIEDE2000 (hand-rolled, validated) | **151.6 ns** |
| 45-pair scan over 10 precomputed OKLab triples | **0.099 µs / page** |
| 10 hex→OKLab conversions (if not cached) | 0.345 µs / page |

So a full "check every pair of the 10 links on this page" pass is **~0.1 µs**. Even a brute-force
repair loop — 10 links × 24 candidate variants × 45 pairs = 10,800 ΔE_OK calls ≈ **88 µs**, or
≈ 1.6 ms if you insisted on CIEDE2000 for every call — is 0.5 %–10 % of one 16.7 ms frame, and it
runs only on render of a changed page, not per keystroke.

For comparison, the plugin's existing per-link colour lookup is p50 ≈ 0.63 µs warm / 1.5 µs cold
(see `perf-public-api-cost-2026-11-29.md`), so a whole-page pairwise pass costs about as much as
**two extra link colour lookups**. Performance is not the constraint here; correctness of the
assignment algorithm is.

External anchors for library costs if you do not hand-roll: culori sRGB→OKLCH ≈ 94 ns/op, OKLCH→P3
≈ 53 ns/op (https://github.com/Evercoder/culori/tree/main/benchmark); `@texel/color` oklch→srgb 60 ns,
culori 53 ns, and a newer lib claiming 47 ns (https://github.com/somejohnbforya/whitepoint);
color.js is 6.5–22× slower than the optimised libraries (https://github.com/color-js/color.js/issues/655).

---

## 7. Current palettes, measured (CIEDE2000, dark variants)

Computed with a CIEDE2000 implementation validated against 7 Sharma test vectors. This matters
because `docs/perceptual-palettes.md` quotes **CIE76** minimum ΔE (e.g. "31.3" for
`perceptual_optimal`), which is not comparable — the same pair is **11.0** in ΔE00, and that sounds
much less impressive for a good reason.

| Palette (dark) | n | min ΔE00 | pairs < 10 | worst pair |
|---|---|---|---|---|
| nord | 8 | **6.9** | 1 | `#88C0D0` / `#8FBCBB` |
| perceptual_no_neon | 8 | **9.3** | 1 | `#00c0f7` / `#45b0ff` |
| perceptual_optimal | 8 | 11.0 | 0 | `#00c1f1` / `#45b0ff` |
| tokyonight | 8 | 13.3 | 0 | `#ff9e64` / `#e0af68` |
| perceptual_soft | 8 | 13.8 | 0 | `#e18da7` / `#e19183` |
| vibrant (default) | 8 | 14.5 | 0 | `#FF5252` / `#FF4081` |
| catppuccin | 7 | 14.7 | 0 | `#c6a0f6` / `#f5bde6` |
| perceptual_vibrant | 7 | 15.4 | 0 | `#ec87a7` / `#eb8c7c` |
| gruvbox | 7 | 16.0 | 0 | `#cc241d` / `#d65d0e` |
| dracula | 7 | 18.2 | 0 | `#BD93F9` / `#FF79C6` |
| vibrant (light) | 8 | 19.2 | 0 | `#2962FF` / `#AA00FF` |

Conclusions:

- The **palettes are mostly fine** at a ΔE00 ≥ 10 floor (two are not: nord 6.9, no_neon 9.3 — both
  are cheap fixes, and both are exactly the "cyan/azure" region the docs already flag as risky).
- `docs/perceptual-palettes.md` should switch its headline metric from CIE76 to CIEDE2000, or the
  numbers will keep overstating distinctness by ~2.8×. The "target minimum ΔE > 25" statement in that
  doc is currently satisfied only in CIE76 and is ~4× optimistic in ΔE00 terms.
- **The palette is not the bottleneck.** §3 is: 8 buckets + hash = guaranteed collisions.

---

## 8. Recommended allocation algorithms, ranked by UX gain vs complexity

### Rank 1 — Two-tier: stable base colour + deterministic per-page repair  ★ best gain/cost

Keep the hash-derived colour as the *canonical* colour. On render, walk the page's distinct link
targets in DOM order; for each, if its canonical colour is within ΔE00 < T of an already-assigned
co-visible colour, substitute the nearest **variant** from a precomputed ladder for that base colour.

Variant ladder: for each base palette entry, precompute k variants at ΔE ≥ 12 from each other and
from the other bases — vary L by ±0.05/±0.10, C by ±0.03, h by ±8°/±16°, clipped to gamut. Store as
`baseIndex → [variant0=canonical, variant1, …]` computed once at palette load.

- **Why it works:** the first link in reading order keeps its canonical colour, so `[[Apple]]` is
  "the pink one" almost everywhere; it only shifts shade on pages where another pink is already
  present. Guarantees a floor by construction instead of probabilistically.
- **Determinism:** pure function of (page's ordered target list, colourRevision, theme). Cache key
  `(filePath, colourRevision)`; invalidate on reroll/theme change — the plugin already has
  `precomputedFiles` and `darkModeRevision` plumbing for this.
- **Cost:** ~80 µs worst case per page, plus one Map. Medium implementation effort (a DOM-order
  collection pass + the ladder).
- **Risk:** colour slightly changes between pages for the colliding minority. That is the explicit
  trade you are making, and it is the right one — indistinguishable colours are strictly worse than
  a shade shift.
- **Gain:** closes the ~100 %-of-pages failure rate to ~0 for ΔE00 ≥ 10 among co-visible links (given
  a ladder deep enough for the page).

### Rank 2 — Palette expansion into the L/C dimension  ★ best gain-per-line-of-code

Move from 7–8 same-lightness hues to 16–24 colours across two lightness planes plus chroma
variation, per §5. Re-derive palettes in OKLab with a ΔE00 ≥ 12 maximin objective rather than by hand.

- **Cost:** low. It is palette data + a doc update; no algorithmic change; all existing plumbing works.
- **Gain:** birthday P(duplicate) for n = 10 drops 100 % → ~89 % (24 slots). Real but insufficient on
  its own; it is the enabler that makes Rank 1's ladder shallow and its visible shifts rare.
- **Do this even if you do nothing else.** Also fix nord/no_neon.
- **Risk:** more colours = more "which one was Apple again" cognitive load, and the palette stops
  matching the theme. Two lightness planes is the sweet spot (Tableau does exactly this).

### Rank 3 — Full proximity-weighted per-page assignment (Palettailor-style)  ★ highest ceiling

Instead of "repair collisions", optimise: assign variants to minimise
`Σ_{pairs} ΔE00(c_i,c_j)^-1 · w(proximity)`, with hard floor ΔE00 ≥ 10, using positions from
`getBoundingClientRect()` or line/block index.

- **Gain:** highest. It can spend the scarce "very different" colours on links that are physically
  adjacent, and give near-identical shades to links in different sections where confusion is
  impossible. Matches the strongest published method.
- **Cost:** high. Needs geometry, a deterministic tie-break (annealing is stochastic — you must seed
  by content hash to stay stable), and it churns on scroll/resize if you are careless. For 10 links
  you can brute-force/greedy rather than anneal.
- **Verdict:** v2. Implement Rank 1 first, structure the code so the "cost function" is pluggable,
  then upgrade the cheap greedy to a proximity-weighted greedy. You almost certainly do not need
  annealing at n ≈ 10.

### Rank 4 — Golden-angle / prime-stride hue offsets  ✗ not recommended

Replace `hash % K` with `hue = (hash·0.6180339887 mod 1)·360`, optionally with a per-file stride.

- **Cost:** trivial.
- **Gain:** near zero for this problem. P(min hue gap < 10°) at n = 10 is 94.6 %, and a 10° gap at
  C = 0.10 is 0.9 JND. It converts "duplicate colours" into "indistinguishable colours" — arguably
  worse, because the user no longer even sees that two links share a colour. It also destroys theme
  harmony, which is the plugin's other selling point.
- **Only use it** as a tiebreaker *within* the variant ladder, not as the primary map.

### Rank 5 — Spatial hash partitioning of the page  ✗ no evidence, do not build

Partition the rendered page into regions and assign colour families per region. No production tool
does this; the principled version of the idea is just Rank 3 with a coarser proximity kernel. The
failure mode (a link near a region boundary flipping shade as you scroll or resize) is user-visible
and hard to explain.

### Rejected: full context-free re-assignment (no stability)
Perfect distinctness per page, but `[[Apple]]` changes colour between pages. This destroys the
plugin's core value proposition and the documented use case ("I use this for fiction writing since
each character is a different link").

---

## 9. Acceptance metric (how to know it worked)

Instrument the existing collision path with the right statistic. Current stats count *palette index*
reuse, which is not the user-visible problem. Replace/augment with:

1. **Per-page P(any co-visible pair with ΔE00 < 10)** — the headline number. Target < 5 %.
2. **Per-page mean number of pairs with ΔE00 < 10** — target ≈ 0.
3. **Stability: % of link targets whose rendered colour changed relative to their canonical colour**
   — target < 10 %, and never for the first occurrence in reading order.
4. Distribution of ΔE00 for the 5th-percentile closest pair, per theme.

The `collision-stats-bug.md` investigation already flags that these stats are snapshot-of-cache and
wiped by `resetColorState()`; whatever you add should be computed from the *render decision* (which
links got which final colour on which page), not from the LRU contents.

---

## 10. Open questions / caveats (honest gaps)

- **No study measures ΔE thresholds for coloured *text runs* specifically.** Everything here is
  extrapolated from patches, symbols, and search targets. ΔE00 ≥ 10 is a defensible engineering
  floor, not a validated text threshold. A 20-person A/B (10 links/page, "click the one you were
  told to find", measure errors and time) would settle it cheaply and is the single highest-value
  experiment available.
- **The 24/51/67/90 counts are greedy lower bounds**, computed with a specific candidate grid and no
  readability constraint. Real numbers will be lower for text on a themed background.
- **CVD is not modelled anywhere in this memo's numbers.** Measured ΔE00 minima assume normal colour
  vision. nord/no_neon/vibrant all rely on hue pairs that may collapse under deuteranopia. A
  simulation pass (Brettel/Machado matrices) over each palette should be added before shipping a
  "perceptual" claim.
- **`getBoundingClientRect()` cost in Live Preview is not measured here.** Rank 3 depends on it;
  Rank 1 (DOM order only) does not. Rank 1 is therefore the safe first step regardless.
- **Theme/background interaction:** a coloured link must also clear the *body text* colour and the
  background. Two links at ΔE00 12 that both sit at ΔE00 3 from the page background are still bad.
  Out of scope here but should be a second constraint in the same optimiser.
- **I did not run the plugin's live collision stats against a real vault**, so the "≈100 % of pages
  have a duplicate" claim is from the birthday model applied to the observed `paletteSize` of 7–8,
  not from measured render data. It should be confirmed with the metric in §9 before being quoted.

---

## Sources

- Palettailor (Lu et al., IEEE TVCG 2021) — ΔE00 ≥ 10 hard constraint, proximity weighting:
  https://arxiv.org/pdf/2009.02969 · https://doi.org/10.1109/tvcg.2020.3030406
- FAA, *Standard Practice: Color Use in Air Traffic Control System Displays* (Carter 1989;
  size-corrected ΔE*uv ≥ 28; the 5–8-colour-limits critique; Derefeldt & Swartling; small-field
  tritanopia): https://rosap.ntl.bts.gov/view/dot/92012
- "A Color-Code Design Tool" (ISAP 2017) — the simpler criterion of 20 vs size-corrected 28:
  https://corescholar.libraries.wright.edu/isap_2017/28
- MIL-STD-1472H — "Colors in a set shall differ from each other by not less than 20 ΔE"
  (§5.17.25.16.2): https://docs.kiwidrone.com.ua/mil-std-1472h-uiux.html
  · full text: https://everyspec.com/MIL-STD/MIL-STD-1400-1499/download.php?spec=MIL-STD-1472H.057041.pdf
- MIL-STD-1472G §5.2.2.3.2(f) — "no more than seven colors… for color recognition"; up to 30 for
  grouping only: https://mreed.umtri.umich.edu/Anthro/MIL-STD-1472G.pdf
- Stone, *In Color Perception, Size Matters* (2012) — size effects, 5 categories insufficient at dot
  size, ΔL* text guidance: https://bildungsportal.sachsen.de/opal/auth/RepositoryEntry/24886575107/CourseNode/101982990579979/stone2012.pdf
- Stone et al., *An Engineering Model for Color Difference as a Function of Size* (CIC 2014) —
  ND(50,2°) ≈ 5–6, ND(50,0.33°) ≈ 11: https://doi.org/10.2352/cic.2014.22.1.art00045
- Carter, *Color coding for rapid location of small symbols* (1988):
  https://onlinelibrary.wiley.com/doi/10.1002/col.5080130407
- Sharma, Wu & Dalal, CIEDE2000 implementation notes (test vectors):
  https://hajim.rochester.edu/ece/sites/gsharma/ciede2000/
- CSS Color 4 — ΔEOK / ΔEOK2 / ΔEOKr2, JND = 0.02 in Oklab, reference JS:
  https://www.w3.org/TR/css-color-4/#color-difference-OK · https://www.w3.org/TR/css-color-4/#color-difference-OK2r
- Ottosson, *A perceptual color space for image processing* (Oklab):
  https://bottosson.github.io/posts/oklab/
- Raph Levien, *An interactive review of Oklab* (hue linearity vs CIELAB, non-Euclidean reality):
  https://raphlinus.github.io/color/2021/01/18/oklab-critique.html
- Lilley, *Better than Lab? Gamut reduction CIE Lab & OKLab* (W3C workshop) — uniformity table,
  ΔE00 reveals Lab non-uniformity, "ΔEOK is simple Euclidean so fast":
  https://www.w3.org/Graphics/Color/Workshop/slides/lilley/lilley.html
- *Oklch+: A Three-Parameter Extension of Oklab* — Oklab STRESS 47.35 vs CIEDE2000 29.13 on COMBVD:
  https://arxiv.org/html/2606.05255v1
- Delta-E thresholds, provenance of the "under 1 is invisible" table, 15× disagreement, ΔE76 vs ΔE00
  non-comparability: https://colouriser.app/learn/how-different-two-colours-need-to-be/
- Kelly 22 colours, Carter & Carter ΔE*uv ≥ 40, Polychrome: https://doi.org/10.18637/jss.v090.c01
- Green-Armytage, *A Colour Alphabet and the Limits of Colour Coding* (26 colours):
  https://eleanormaclure.wordpress.com/wp-content/uploads/2011/03/colour-coding.pdf
- Glasbey et al., *Colour displays for categorical images*: https://strathprints.strath.ac.uk/30312/1/colorpaper_2006.pdf
- Krzywinski, maximally-distinct k-means colour sets under ΔE00:
  https://mk.bcgsc.ca/colorblind/distinct.colors.mhtml
- distinctipy (implementation + its cheap RGB metric): https://github.com/alan-turing-institute/distinctipy
- qualpalr comparison of distinctipy / palettailor / qualpal:
  https://cran.r-project.org/web/packages/qualpalr/vignettes/comparisons.html
- Golden-angle hues: https://jonikorpi.com/golden-ratio-hues/
- Grafana colour assignment docs (order vs name, "colors change with order"):
  https://grafana.com/docs/cloud/learn-and-build/visualizations/panels-visualizations/configure-standard-options/
  · maintainer confirmation: https://github.com/grafana/grafana/discussions/44174
  · classic palette source: https://fossies.org/linux/grafana/packages/grafana-data/src/utils/namedColorsPalette.ts
- d3 category20 removal / categorical scale limits:
  https://elijahmeeks.com/archive/blog/2015_08_02_orthodoxcolor.html · https://d3js.org/d3-scale-chromatic/categorical
- Tableau 10 design (light-dark pairs, range of lightness values):
  https://www.tableau.com/blog/colors-upgrade-tableau-10-56782
- Observable 10 (small-mark differentiation, CVD analysis):
  https://old.observablehq.com/blog/crafting-data-colors
- Wilke, *Fundamentals of Data Visualization* ch. 19 (3–5 categories best, 8–10 max, small marks):
  https://f0nzie.github.io/dataviz-wilke-2020/color-pitfalls.html
- GitHub label default palette (16, random pick):
  https://gist.github.com/borekb/d61cdc45f0c92606a92b15388cf80185 · https://github.com/cli/cli/issues/446
- LS_COLORS static map + adjacency hand-tuning: https://github.com/trapd00r/LS_COLORS
  · eza: https://github.com/eza-community/eza/blob/main/man/eza_colors.5.md
- Obsidian: Supercharged Links https://github.com/mdelobelle/obsidian_supercharged_links ·
  Colored Tags Wrangler https://github.com/code-of-chaos/obsidian-colored_tags_wrangler ·
  Link Colorer https://community.obsidian.md/plugins/link-colorer ·
  forum request https://forum.obsidian.md/t/is-it-possible-to-differentiate-colors-between-various-links-internal-external-via-https-external-but-to-own-documents/39552
- JS colour library performance: https://github.com/Evercoder/culori/tree/main/benchmark ·
  https://github.com/somejohnbforya/whitepoint · https://github.com/color-js/color.js/issues/655 ·
  https://dev.to/dkryaklin/how-i-built-the-fastest-color-manipulation-library-in-typescript-and-the-optimization-techniques-i-56al

### Local files referenced
- `docs/perceptual-palettes.md` (CIELAB palettes; headline metric is CIE76 — needs restating in ΔE00)
- `src/color-utils.ts:447` `selectPaletteIndexWithLoadBalancing` (hash % K → global least-used walk)
- `src/settings-data.ts` `PALETTES` (7–8 entries per theme, single lightness band)
- `research/collision-stats-bug.md` (why the existing stats cannot answer the §9 question as-is)
- `research/perf-public-api-cost-2026-11-29.md` (0.63 µs warm per-link lookup)
