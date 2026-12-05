/**
 * Tests for the pure indicator core (src/indicators.ts): the gender
 * normalization corpus (verbatim junk from research/novel-vault-link-metadata.md
 * §B), filename-prefix classification, inline-field extraction, and the
 * revision-counter memo copied from getTargetColorMap/getColorRevision.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
	INDICATOR_GENDER_CORPUS,
	bumpIndicatorRevision,
	chooseIndicatorCarrier,
	extractInlineFieldValue,
	getIndicatorMap,
	getIndicatorRevision,
	matchesIndicatorPrefix,
	normalizeGender,
	parseIndicatorPrefixes,
	resetIndicatorState,
} from "../src/indicators";

describe("normalizeGender (research-memo corpus)", () => {
	it("maps every corpus entry to its expected normalized result", () => {
		for (const entry of INDICATOR_GENDER_CORPUS) {
			expect(normalizeGender(entry.raw), entry.note).toBe(entry.expected);
		}
	});

	it("is total over weird input types", () => {
		expect(normalizeGender(undefined)).toBeNull();
		expect(normalizeGender(null)).toBeNull();
		expect(normalizeGender({ gender: "Female" })).toBeNull();
		expect(normalizeGender(["Female"])).toBeNull();
	});
});

describe("parseIndicatorPrefixes", () => {
	it("splits, trims, case-folds and drops empties (per-item trimming)", () => {
		expect(parseIndicatorPrefixes(" Char - ,  , World Group - ")).toEqual([
			"char -",
			"world group -",
		]);
	});

	it("keeps internal spacing so drift variants cannot match", () => {
		expect(parseIndicatorPrefixes("Char - ")).toEqual(["char -"]);
	});

	it("returns an empty list for empty input", () => {
		expect(parseIndicatorPrefixes("")).toEqual([]);
		expect(parseIndicatorPrefixes(" , , ")).toEqual([]);
	});
});

describe("matchesIndicatorPrefix", () => {
	const prefixes = parseIndicatorPrefixes("Char - ");

	it("matches qualifying names case-insensitively", () => {
		expect(matchesIndicatorPrefix("Char - Nara Fumika", prefixes)).toBe(true);
		expect(matchesIndicatorPrefix("char - nara fumika", prefixes)).toBe(true);
		expect(matchesIndicatorPrefix("CHAR - Balerion (Dragon)", prefixes)).toBe(true);
	});

	it("does not match non-qualifying targets", () => {
		expect(matchesIndicatorPrefix("Chapter - T1 Stupified", prefixes)).toBe(false);
		expect(matchesIndicatorPrefix("World - Cookery Lady", prefixes)).toBe(false);
		expect(matchesIndicatorPrefix("Nara Fumika", prefixes)).toBe(false);
	});

	it("classifies path-inclusive targets on their basename", () => {
		expect(matchesIndicatorPrefix("World Building/Char - Lursenell", prefixes)).toBe(true);
		expect(matchesIndicatorPrefix("Novel/Game of Thrones/Chapter - T1", prefixes)).toBe(false);
	});

	it("drift variants do NOT auto-match (only configured prefixes)", () => {
		expect(matchesIndicatorPrefix("Chara - X", prefixes)).toBe(false);
		expect(matchesIndicatorPrefix("Char-X", prefixes)).toBe(false);
		expect(matchesIndicatorPrefix("Charater - X", prefixes)).toBe(false);
	});

	it("prefix matching is trimmed: 'Char -X' and 'Char - X' both qualify", () => {
		// Parsing trims each configured prefix, so "Char - " and "Char -"
		// behave identically; drift like "Chara - " stays distinct.
		expect(matchesIndicatorPrefix("Char -X", prefixes)).toBe(true);
		expect(matchesIndicatorPrefix("Chara - X", prefixes)).toBe(false);
		expect(matchesIndicatorPrefix("Charater - X", prefixes)).toBe(false);
	});

	it("never matches when no prefixes are configured", () => {
		expect(matchesIndicatorPrefix("Char - X", [])).toBe(false);
	});
});

describe("extractInlineFieldValue", () => {
	const body = [
		"---",
		"aliases:",
		"  - Nara Fumika",
		"---",
		"mode:: #mode/hobby🐬",
		"topics::",
		"fandom::",
		"",
		"# About",
		"name:: Nara Fumika",
		"gender:: Female",
		"",
		"birthdate::",
	].join("\n");

	it("extracts the inline field value from a template-style body", () => {
		expect(extractInlineFieldValue(body, "gender")).toBe("Female");
	});

	it("returns undefined when the key never appears", () => {
		expect(extractInlineFieldValue(body, "sex")).toBeUndefined();
	});

	it("returns empty string when only bare key:: lines exist", () => {
		expect(extractInlineFieldValue("topics::\nfandom::", "topics")).toBe("");
	});

	it("prefers the first non-empty value over earlier bare ones", () => {
		expect(extractInlineFieldValue("gender::\nname:: x\ngender:: Male", "gender")).toBe("Male");
	});

	it("matches the key case-insensitively (drift-tolerant), tolerant of spacing and CRLF", () => {
		expect(extractInlineFieldValue("Gender:: Female", "gender")).toBe("Female");
		expect(extractInlineFieldValue("gender::   Female", "gender")).toBe("Female");
		expect(extractInlineFieldValue("gender:: Female\r\nname:: x", "gender")).toBe("Female");
	});

	it("escapes regex metacharacters in the key", () => {
		expect(extractInlineFieldValue("a.b:: Male", "a.b")).toBe("Male");
		expect(extractInlineFieldValue("axb:: Male", "a.b")).toBeUndefined();
	});
});

describe("chooseIndicatorCarrier (exactly one glyph span per link)", () => {
	it("piped link: the first alias deco carries, pre-pipe decos do not", () => {
		const segment = [
			{ isAlias: false, id: "target" },
			{ isAlias: true, id: "alias" },
		];
		const carrier = chooseIndicatorCarrier(segment, true);
		expect(carrier?.id).toBe("alias");
		expect(segment.filter((d) => d.isAlias).length + segment.filter((d) => !d.isAlias).length).toBe(2);
	});

	it("multi-node alias: only the first alias deco carries", () => {
		const segment = [
			{ isAlias: false, id: "t1" },
			{ isAlias: false, id: "t2" },
			{ isAlias: true, id: "alias-1" },
			{ isAlias: true, id: "alias-2" },
		];
		expect(chooseIndicatorCarrier(segment, true)?.id).toBe("alias-1");
	});

	it("plain link (no pipe): the target span carries", () => {
		const segment = [{ isAlias: false, id: "target" }];
		expect(chooseIndicatorCarrier(segment, false)?.id).toBe("target");
	});

	it("degenerate piped link (empty alias): the first target span carries", () => {
		const segment = [{ isAlias: false, id: "target" }];
		expect(chooseIndicatorCarrier(segment, true)?.id).toBe("target");
	});

	it("returns the same object instance (caller sets the flag on it)", () => {
		const segment = [{ isAlias: false }, { isAlias: true }];
		expect(chooseIndicatorCarrier(segment, true)).toBe(segment[1]);
	});

	it("is safe on an empty segment", () => {
		expect(chooseIndicatorCarrier([], false)).toBeUndefined();
		expect(chooseIndicatorCarrier([], true)).toBeUndefined();
	});
});

describe("indicator revision memo", () => {
	beforeEach(() => resetIndicatorState());

	it("memoizes the built map behind the revision counter", () => {
		let builds = 0;
		const build = () => {
			builds++;
			return new Map([["char - a", "f" as const]]);
		};
		const first = getIndicatorMap(build);
		expect(first.get("char - a")).toBe("f");
		expect(getIndicatorMap(build)).toBe(first);
		expect(builds).toBe(1);
	});

	it("rebuilds after a revision bump and bumps are observable", () => {
		const build = () => new Map([["char - b", "m" as const]]);
		const firstInstance = getIndicatorMap(build);
		const before = getIndicatorRevision();
		resetIndicatorState();
		expect(getIndicatorRevision()).toBeGreaterThan(before);
		expect(getIndicatorMap(build)).not.toBe(firstInstance);
	});

	it("memoizes behind the revision: a second builder is ignored until a bump", () => {
		const a = getIndicatorMap(() => new Map());
		const b = getIndicatorMap(() => new Map([["x", "f" as const]]));
		expect(b).toBe(a); // same revision → builder not re-run
		expect(b.has("x")).toBe(false);
		bumpIndicatorRevision();
		expect(getIndicatorMap(() => new Map([["x", "f" as const]]))).not.toBe(a);
	});
});
