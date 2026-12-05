# Novel-Writing Vault Research Memo — Link Metadata & Naming Conventions

*For links-coloring plugin ideation. Read-only survey, Dec 5 2026.*

## Headline finding

The user's remembered convention ("`chap-` / `char-` prefixes") is slightly wrong. The real convention is **`Type - Name` with a space-dash-space separator**: `Char - Huan Jiuling.md`, `Chapter - T1 Stupified.md`. And the per-character metadata the user calls "frontmatter" is mostly **Dataview inline fields (`key:: value`) in the body**, not YAML — the YAML frontmatter block in character notes contains *only* `aliases`. This matters hugely for implementation: Obsidian's built-in frontmatter-based link coloring cannot see `gender::`; the plugin must read inline fields (via `metadataCache.getAllPropertyInfos` won't work — needs `dataview` API or manual parse of `getFileCache().listItems`/text).

Vault: ~13,400 md notes (excl. .trash/.git), ~4,955 character notes, ~5,700 chapter notes, ~550k wikilinks in Novel/ chapters alone (README claims ~3.7M words, 400+ stories).

---

## A. Folder structure & naming conventions

### Folders

- `Novel/[Fandom]/[Character Archetype]/[Story]/` — chapters live here. 38 fandoms (Ancient China, Naruto, Game of Thrones, Magic Char, Stone Age…), 400+ story folders. E.g. `Novel/Game of Thrones/Teen Char (Bastard of Aemon)/Bale Darling/Chapter - T1 Stupified.md`
- `World Building/` — **flat folder, 6,086 entries**, holds most `Char -`, `World -`, `Article Source -` notes
- Vault root — also holds ~25 `Char - X.md` and ~5 `World - X.md` files (loose)
- `10 Templates/11 File Template/` — 130+ Templater templates; **many filenames themselves start with `Char - ` / `World Group - `** (e.g. `Char - Character Template (Chinese).md`) → must exclude from any prefix-based coloring
- `Attachments/` — contains excalidraw notes like `Char - Lihnair Glaxin 2023-08-11 17.31.35.excalidraw.md` (prefix pollution)
- Author maintains a self-written `Novel/README-FOLDER-STRUCTURE.md` documenting the whole convention — the plugin's spec is effectively written down there.

### Prefix → entity type → count (basename before " - ", all .md excl. .trash/.git)

| Prefix | Entity | Count | Real examples |
|---|---|---|---|
| `Chapter - ` | chapter | ~5,659 (5,694 incl. variants) | `Chapter - T11 Children.md`, `Chapter - T1 Stupified.md`, `Chapter - day 3h - The faction groups.md` |
| `Char - ` | character | ~4,955 | `Char - Nara Fumika.md`, `Char - Balerion (Dragon).md`, `Char - Kayou (Wolf).md` |
| `About - ` | story overview | ~460 | `About - Lost in Lust.md` |
| `World Group - ` | org/family/clan | ~440 | `World Group - Xuan Clan.md`, `World Group - First ANBU.md` |
| `World - ` | worldbuilding misc | ~371 | `World - Cookery Lady.md`, `World - Swap Villagers.md` |
| `PWP - ` / `Pwp` / `pwp` | smut one-off | ~145 | `Pwp - AI Porn (Ancient China).md` |
| `InfoMap - ` | infographic | ~98 | `InfoMap - Child Development Timeline.md` |
| `World Place - ` | location | ~94 | `World Place - Konohagakure.md` |
| `Plot - ` | plot note | ~45 | — |
| `World Beast - ` | creature | ~44 | — |
| `World Item - ` | item | ~33 | `World Item - Angelica's Brew.md` |
| `World Race - ` | species | ~25 | — |
| `World Info - ` | lore | ~22 | `World Info - Transmigator Treasure Grounds.md` |
| `ALT T#…` | alternate chapter | few | `ALT T26 Turk Infiltration.md` |
| `ChapterIndex`, `P Chap`, `Chap`, `chapter`, `Chapter P`, `Chara` | drift variants | ~110 total | lowercase/mixed variants exist |

Chapter numbering is embedded in filename as `T#` (timeline chapter number), not as frontmatter.

---

## B. Character note metadata

### Evidence — verbatim, `Char - Nara Fumika.md` (representative template output)

```markdown
---
aliases:
  - Nara Fumika
  - Fumika
  - Elder Fumika
---
mode:: #mode/hobby🐬
kind:: #Fic/Character🧍
topics::
fandom::
date:: [[Sunday December 28th 2025]]
summary::

# About
name:: Nara Fumika
traits:: Nara Elder who is decisive
motivation::
gender:: Female

birthdate::
affliation::
world::
```

(Char files at `World Building/Char - Lursenell.md` add: `affiliation::` (linked values), `position:: [[World Group - O-6 Colonel (Rank)]]`, `department::`.)

### Field vocabulary (grep counts across all 4,955 `Char - *.md`)

| Field | Files | Notes |
|---|---|---|
| `traits::` | 4,959 | |
| `name::` | 4,954 | |
| `kind::` | 4,953 | value `#Fic/Character🧍` on 4,967 files — reliable type marker |
| `gender::` | **2,582 (52%)** | the field of interest |
| `birthdate::` | 4,934 | mostly empty |
| `world::` | 3,530 | |
| `affliation::` | 2,987 | **misspelled** |
| `affiliation::` | 1,869 | correct spelling, same field, two keys |
| `position::` / `department::` | 276 / 240 | linked to World Group rank/department notes |
| `status::` (alive/dead?) | 170 | low coverage |
| `race::` | 141 | |
| `father::` | 78 | family relations exist but sparse |

### GENDER — exact keys & values

- Key: always **`gender::`** (inline field). Zero YAML-style `gender: value` occurrences in Char files.
- Coverage: **2,582 / 4,954 ≈ 52%**. A gender indicator will be blank for half the cast.
- Value distribution:

| Value | Count |
|---|---|
| `Male` | 1,557 |
| `Female` | 986 |
| `female` (lowercase) | 9 |
| `undefined` | 8 |
| `Other` | 7 |
| *(empty)* | 5 |
| `male` (lowercase) | 4 |
| Free-text junk | ~10 |

Junk examples (verbatim): `Male....`, `Male,Female`, `Female / Male (in some stories)`, `Female (I turned her female from male)`, `female, main wife , evil enough to sell off the older shu son ([[Char - Yu HanZhou|Yu HanZhou]])` — note this one embeds a wikilink; and two Templater leftovers: `gender:: <%-*` / `gender:: <%-* tR += result.Gender.value %>`. Parser must: case-fold, trim, accept M/F/Other, and treat everything else as unknown. No pronoun fields exist anywhere.

---

## C. Chapter note metadata

Verbatim, `Novel/Game of Thrones/Unusual Twist/Family by another name/Chapter - T1 Already this age.md`:

```markdown
---
date: [[2025-05-25]]
tags: [Fic/Chapter📚]
series:
summary:
---
```

Variants seen: `mode: #mode/hobby🐬`, `world_date:` (in-story calendar), `series`, plain `date: 2025-12-08`.

- **No POV frontmatter field exists** (grep for `pov*::` = 0 hits). POV is expressed as body headings: `## Char`, `## XL`, `## Jiuling` (character-name H2 sections) per README.
- Chapter number only in filename (`T#`), gaps allowed, plus `ALT T#` variants.
- `kind:: #Fic/Chapter📚` appears inline on 1,352 files (some chapters also carry it in body), YAML `tags: [Fic/Chapter📚]` on most.
- Date formats inconsistent: `[[2025-05-25]]`, `[[Friday May 8th 2026]]`, `2025-12-08`.

---

## D. Link patterns

Measured over 4,850 `Chapter - *.md` files in `Novel/`:

| Metric | Value |
|---|---|
| Total wikilinks | **550,480 (~113 per chapter)** |
| Aliased `[[target\|alias]]` | 543,887 (**98.8%**) |
| Plain `[[target]]` | 6,593 (1.2%) |
| Links targeting `Char - ` notes | 521,151 (**94.7%**) |
| → `World Group - ` | 10,186 |
| → `World - ` | 7,458 |
| → `Chapter - ` | 4,992 |
| → `World Place - ` | 2,915 |
| → `World Item - ` | 1,037 |
| → with folder path in target (`World Building/Char - …`) | ~213 |

Canonical style (verbatim from `Chapter - T1 Stupified.md`):

```markdown
"Viserys? He is already married." [[Char - Baelon Targaryen|Baelon]] corrected.
```

**The display alias strips the `Char - ` prefix** (and often the surname). Implication: any visual indicator must resolve the *link target* (`path`/`link` in `linkCache`), never the display text; and the target's note may itself be reachable under one of its `aliases`. Char notes have `aliases:` at 99.9% coverage (4,951/4,954), typically bare name + title variants (`Fumika`, `Elder Fumika`, `Colonel Lursenell`).

---

## E. Data-quality concerns a feature would trip on

1. **Metadata is inline Dataview fields, not frontmatter** — in character notes. The YAML block only has `aliases`. Obsidian's native "frontmatter links" coloring can't drive off `gender::`; need Dataview index (`dv.page(path).gender`) or regex over file text (files are small, ~500 bytes avg — cheap).
2. **Gender coverage 52%** with case variants (`Male/male`) and free-text junk incl. embedded wikilinks and Templater residue. Feature must have a graceful "unknown" state, not two-state M/F.
3. **`affliation` vs `affiliation`** — 2,987 vs 1,869 split of the same field. Same drift will hit any new field reads; match on multiple spellings.
4. **Type info lives in 3 parallel systems** (filename prefix, `kind::` inline emoji-tag, YAML `tags`) with partial drift (e.g. `Chara - ` prefix ×3, chapters with `kind::` but no prefix variant). Filename prefix is the most complete (~99%+) and cheapest signal.
5. **Prefix lookalikes**: `10 Templates/Char - Character Template (Chinese).md`, `Attachments/Char - ….excalidraw.md`, `Writing Archive/Char - …` — prefix alone isn't type truth; filter by folder or check `kind::`.
6. **Aliases hide the prefix** in rendered text (98.8% of links aliased) — indicator rendering must hook the resolved target, and hovering/backlink matching should consult the note's `aliases` list.
7. **Chapter naming isn't uniform**: `Chapter - `, `P Chap`, `Chap`, `chapter`, `ChapterIndex`, `ALT T#…`. A regex like `^(Chapter|P Chap|Chap) - ` covers most but check case-insensitively.
8. **Path-inclusive link targets** (`[[World Building/Char - X]]`) exist — normalize when resolving.
9. **Link volume is huge** (550k links, ~113/chapter): any per-link DOM work must be batched/virtualized; per-note metadata lookups should be cached, not re-parsed per link instance.
10. Vault-root loose `Char - ` notes vs `World Building/` notes use slightly different field sets (`position::`/`department::` only in newer World Building ones).

## Comparison: TestPlugin vault (`/Users/caffae/Notes/TestPlugin`)

Generic scratch content only — `Welcome.md`, `Today.md`, `Main/`, `Test Folder/`, `Test Priority/`, `Simple Only One/`, `Canvas Templates/`, `Drafts for Editor to Clipboard/`, `Nested Bullet Lists/`, plus a couple of stray topic notes. No `Char - `/`Chapter - ` conventions, no character metadata. Plugin testing against realistic data needs fixtures copied from Novel-Writing patterns.

## Source paths (evidence)

- `Novel/README-FOLDER-STRUCTURE.md` — author-written convention spec
- `Char - Nara Fumika.md`, `Char - Consort Song.md`, `Char - Qing Hushui.md` (vault root) — inline-field character notes
- `World Building/Char - Lursenell.md` — extended field set
- `10 Templates/11 File Template/Char - Character Template (Chinese).md` — generator template
- `Novel/Game of Thrones/Teen Char (Bastard of Aemon)/Bale Darling/Chapter - T1 Stupified.md` — aliased-link chapter
- `Novel/Game of Thrones/Unusual Twist/Family by another name/Chapter - T1 Already this age.md` — minimal chapter YAML
- `World Group - Xuan Clan.md` — group note (mostly dataview queries)
