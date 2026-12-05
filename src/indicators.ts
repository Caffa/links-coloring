/**
 * Pure gender-indicator logic for qualifying wiki-links.
 *
 * No Obsidian imports — mirrors page-repair.ts's pure-core convention so the
 * whole layer is unit-testable in vitest without the obsidian mock. The only
 * indicator file allowed to touch Obsidian APIs is indicators-adapter.ts.
 *
 * Identity note (research/non-color-indicators-prep memo §B): link COLORS key
 * on cleaned link text. Indicators are a NEW identity layer keyed on the
 * resolved target file's gender field; the two layers stay independent and
 * this module never touches color caches or page-repair state.
 */

/** Normalized gender kind. Null (elsewhere) means "no marker rendered". */
export type IndicatorKind = "f" | "m";

/** CSS classes emitted on the existing Decoration.mark / <a> elements. */
export const INDICATOR_F_CLASS = "lc-ind-f";
export const INDICATOR_M_CLASS = "lc-ind-m";

export function indicatorClass(kind: IndicatorKind): string {
	return kind === "f" ? INDICATOR_F_CLASS : INDICATOR_M_CLASS;
}

/** Glyph presets for the settings dropdown; "custom" keeps the user fields. */
export type IndicatorGlyphStyleId = "glyphs" | "cjk" | "custom";

export const INDICATOR_GLYPH_PRESETS: Record<
	Exclude<IndicatorGlyphStyleId, "custom">,
	{ female: string; male: string }
> = {
	glyphs: { female: "❀", male: "⚔" },
	cjk: { female: "女", male: "男" },
};

// --- Gender normalization ---

const FEMALE_VALUES = new Set(["female", "f", "woman", "girl", "♀"]);
const MALE_VALUES = new Set(["male", "m", "man", "boy", "♂"]);

/**
 * Case-fold, trim, strip trailing punctuation, then map onto "f" | "m".
 * EVERYTHING else — empty, undefined, prose, multi-values ("Male,Female"),
 * free-text notes, Templater residue ("<%-*"), "other" — normalizes to null,
 * i.e. no marker. Junk corpus: research/novel-vault-link-metadata.md §B.
 */
export function normalizeGender(raw: unknown): IndicatorKind | null {
	if (typeof raw !== "string") return null;
	const value = raw.trim().toLowerCase().replace(/[.,;:!?)\]…]+$/u, "");
	if (FEMALE_VALUES.has(value)) return "f";
	if (MALE_VALUES.has(value)) return "m";
	return null;
}

export interface GenderCorpusEntry {
	raw: unknown;
	expected: IndicatorKind | null;
	note: string;
}

/**
 * Shared edge-case corpus, verbatim values from the Novel-Writing vault
 * research memo §B (gender:: field coverage is 52%, values are messy).
 */
export const INDICATOR_GENDER_CORPUS: readonly GenderCorpusEntry[] = [
	{ raw: "Female", expected: "f", note: "canonical (986 files)" },
	{ raw: "Male", expected: "m", note: "canonical (1557 files)" },
	{ raw: "female", expected: "f", note: "lowercase (9 files)" },
	{ raw: "male", expected: "m", note: "lowercase (4 files)" },
	{ raw: "  Female  ", expected: "f", note: "whitespace padding" },
	{ raw: "F", expected: "f", note: "letter initial" },
	{ raw: "M", expected: "m", note: "letter initial" },
	{ raw: "Woman", expected: "f", note: "synonym" },
	{ raw: "Man", expected: "m", note: "synonym" },
	{ raw: "Girl", expected: "f", note: "synonym" },
	{ raw: "Boy", expected: "m", note: "synonym" },
	{ raw: "♀", expected: "f", note: "symbol" },
	{ raw: "♂", expected: "m", note: "symbol" },
	{ raw: "Female.", expected: "f", note: "trailing period" },
	{ raw: "Male....", expected: "m", note: "verbatim junk: trailing dots" },
	{ raw: "Male,Female", expected: null, note: "verbatim junk: multi-value" },
	{
		raw: "Female / Male (in some stories)",
		expected: null,
		note: "verbatim junk: prose",
	},
	{
		raw: "Female (I turned her female from male)",
		expected: null,
		note: "verbatim junk: free text",
	},
	{
		raw: "female, main wife , evil enough to sell off the older shu son ([[Char - Yu HanZhou|Yu HanZhou]])",
		expected: null,
		note: "verbatim junk: wikilink-embedded value",
	},
	{ raw: "<%-*", expected: null, note: "verbatim Templater residue" },
	{
		raw: "<%-* tR += result.Gender.value %>",
		expected: null,
		note: "verbatim Templater residue",
	},
	{ raw: "undefined", expected: null, note: "literal string (8 files)" },
	{ raw: "Other", expected: null, note: "unmapped category (7 files)" },
	{ raw: "", expected: null, note: "empty value (5 files)" },
	{ raw: "   ", expected: null, note: "whitespace only" },
	{ raw: undefined, expected: null, note: "missing value" },
	{ raw: null, expected: null, note: "null value" },
	{ raw: 42, expected: null, note: "non-string type" },
];

// --- Filename-prefix classification ---

/**
 * Parse the comma-separated prefix setting: trimmed, case-folded, empties
 * dropped. Prefixes keep their internal spacing ("char - " has a trailing
 * space, so "Char -X" does not match — that drift must stay unmarked).
 */
export function parseIndicatorPrefixes(raw: string): string[] {
	return raw
		.split(",")
		.map((prefix) => prefix.trim().toLowerCase())
		.filter((prefix) => prefix.length > 0);
}

/**
 * Does a link target qualify? Case-insensitive prefix match on the target's
 * basename — path-inclusive targets ([[World Building/Char - X]]) classify on
 * the part after the last slash. Only CONFIGURED prefixes match; drift
 * variants ("Chara - ", "Chapter - ") never auto-match.
 */
export function matchesIndicatorPrefix(
	targetName: string,
	prefixes: readonly string[],
): boolean {
	if (prefixes.length === 0) return false;
	const name = targetName.trim().toLowerCase();
	const base = name.slice(name.lastIndexOf("/") + 1);
	return prefixes.some((prefix) => base.startsWith(prefix));
}

// --- Dataview inline-field extraction ---

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extract the first non-empty `key:: value` inline (Dataview) field from a
 * note body. The Novel-Writing vault keeps gender as a body inline field
 * (`gender:: Female`), NOT in YAML frontmatter (research memo §B). Returns
 * undefined when the key never appears; an empty string when only bare
 * `key::` lines exist. Later non-empty lines win over earlier bare ones.
 */
export function extractInlineFieldValue(
	body: string,
	key: string,
): string | undefined {
	const re = new RegExp(`^${escapeRegExp(key.trim())}::[ \\t]*(.*)$`, "gim");
	let first: string | undefined;
	let match: RegExpExecArray | null;
	while ((match = re.exec(body)) !== null) {
		const value = (match[1] ?? "").trim();
		if (value.length > 0) return value;
		if (first === undefined) first = value;
	}
	return first;
}

// --- One-span carrier selection ---

/**
 * Pick the ONE decoration that carries the marker glyph among a link's
 * decoration segment. Piped links render their alias as the visible span
 * (the pre-pipe span is hidden in Live Preview) — marking both would double
 * the glyph in Source mode and transiently under the cursor. The carrier is
 * the first alias deco; degenerate piped links (empty alias) and plain
 * links carry it on their (first) target span.
 */
export function chooseIndicatorCarrier<T extends { isAlias: boolean }>(
	segment: readonly T[],
	hasPipe: boolean,
): T | undefined {
	if (segment.length === 0) return undefined;
	return hasPipe
		? (segment.find((d) => d.isAlias) ?? segment[0])
		: segment[0];
}

// --- Revision-counter memo (copy of getTargetColorMap/getColorRevision) ---

let indicatorRevision = 0;
let indicatorMapMemo: ReadonlyMap<string, IndicatorKind> | null = null;
let indicatorMapMemoRevision = -1;

/** Monotonic revision, bumped whenever indicator data changed downstream. */
export function getIndicatorRevision(): number {
	return indicatorRevision;
}

/**
 * Increment the revision (async backfill fills, metadata invalidation,
 * cache resets). Peers holding the memoized map rebuild on the next
 * getIndicatorMap call.
 */
export function bumpIndicatorRevision(): void {
	indicatorRevision++;
}

/**
 * Memoized cleaned-target-key → kind map, rebuilt only when the revision
 * changed. builder() must return a FRESH map; the memo instance is shared
 * between consumers and must be treated as read-only.
 */
export function getIndicatorMap(
	builder: () => ReadonlyMap<string, IndicatorKind>,
): ReadonlyMap<string, IndicatorKind> {
	if (
		indicatorMapMemo !== null &&
		indicatorMapMemoRevision === indicatorRevision
	) {
		return indicatorMapMemo;
	}
	indicatorMapMemo = builder();
	indicatorMapMemoRevision = indicatorRevision;
	return indicatorMapMemo;
}

/** Pure-state reset: drop the memo and force peers to rebuild. */
export function resetIndicatorState(): void {
	indicatorMapMemo = null;
	indicatorMapMemoRevision = -1;
	bumpIndicatorRevision();
}
