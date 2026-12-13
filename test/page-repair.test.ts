/**
 * Tests for per-page collision repair (src/page-repair.ts).
 *
 * Fixture colors are drawn from the real PALETTES: the near pair is nord
 * dark's #88C0D0 / #8FBCBB (the palette's own closest pair, ΔE00 ≈ 6.9 — the
 * risky pair flagged in research/perceptual-link-color-distinctness-2026-12-05.md),
 * and the far pair #88C0D0 / #BF616A (ΔE00 ≈ 48.6).
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
	type Lab,
	contrastRatio,
	deltaE2000,
	parseHexRgb,
	srgbHexToCielab,
} from "../src/color-distance";
import { rgbToHsl } from "../src/color-utils";
import {
	buildVariantLadder,
	ensureContrast,
	MIN_CONTRAST_RATIO,
	repairPageColors,
	resetPageRepairState,
	THEME_BACKGROUNDS,
} from "../src/page-repair";

const NEAR_A = "#88C0D0"; // first link keeping its base
const NEAR_B = "#8FBCBB"; // near-duplicate base that must shift
const FAR = "#BF616A"; // perceptually far from NEAR_A

function fixtureBase(target: string): string {
	if (target === "Alice") return NEAR_A;
	if (target === "Bella") return NEAR_B;
	if (target === "Clara") return FAR;
	return NEAR_A;
}

describe("buildVariantLadder", () => {
	beforeEach(() => resetPageRepairState());

	it("excludes the base and grays and is ordered by ascending ΔE00 from the base", () => {
		const ladder = buildVariantLadder("#5e8e99");
		expect(ladder.length).toBeGreaterThan(0);
		expect(ladder).not.toContain("#5e8e99");
		let previous = -1;
		for (const hex of ladder) {
			const d = deltaE2000(srgbHexToCielab(hex), srgbHexToCielab("#5e8e99"));
			expect(d).toBeGreaterThanOrEqual(previous);
			previous = d;
			const h = hex.replace("#", "");
			const channels = [0, 2, 4].map((i) => parseInt(h.substring(i, i + 2), 16));
			expect(Math.max(...channels) - Math.min(...channels)).toBeGreaterThanOrEqual(12);
		}
	});

	it("is deterministic and cached (same array instance on repeat)", () => {
		expect(buildVariantLadder("#88C0D0")).toBe(buildVariantLadder("#88C0D0"));
	});

	it("is empty for a near-gray base color", () => {
		expect(buildVariantLadder("#808080")).toEqual([]);
	});
});

describe("buildVariantLadder parameterization (settings-driven magnitudes)", () => {
	beforeEach(() => resetPageRepairState());

	it("defaults reproduce the shipped ±28° hue / ±5 L* ladder", () => {
		const base = "#5e8e99";
		// Same cache key ⇒ the default call IS the legacy-parameter call.
		expect(buildVariantLadder(base)).toBe(buildVariantLadder(base, 28, 5));
	});

	it("hueShiftMax=0 yields lightness-only variants (palette hue preserved)", () => {
		const baseLab = srgbHexToCielab("#5e8e99");
		const baseHsl = srgbHexToHsl("#5e8e99");
		const ladder = buildVariantLadder("#5e8e99", 0, 5);
		expect(ladder.length).toBeGreaterThan(0);
		let lightnessMoved = false;
		for (const hex of ladder) {
			// Every variant sits on the base hue: a* / b* direction unchanged.
			const variantLab = srgbHexToCielab(hex);
			const baseAngle = Math.atan2(baseLab[2], baseLab[1]);
			const variantAngle = Math.atan2(variantLab[2], variantLab[1]);
			const diff = Math.abs(
				Math.atan2(Math.sin(variantAngle - baseAngle), Math.cos(variantAngle - baseAngle)),
			);
			// Lab→sRGB→Lab rounds through 8-bit channels, so allow a small
			// quantization tolerance (the default ladder shifts hue by up to 28°).
			expect(diff).toBeLessThan(0.1);
			if (Math.abs(srgbHexToHsl(hex).l - baseHsl.l) > 1e-9) lightnessMoved = true;
		}
		// The lightness rungs really engaged.
		expect(lightnessMoved).toBe(true);
		// Lightness-only means the ladder differs from the default (hue-shifting) one.
		expect(ladder).not.toEqual(buildVariantLadder("#5e8e99", 28, 5));
	});

	it("hueShiftMax=0 and lightnessShiftMax=0 collapse to the base color (empty ladder)", () => {
		expect(buildVariantLadder("#5e8e99", 0, 0)).toEqual([]);
	});

	it("caches per (base, hueMax, lightMax) combination", () => {
		const base = "#88C0D0";
		const zeroHue = buildVariantLadder(base, 0, 5);
		const defaultHue = buildVariantLadder(base, 28, 5);
		expect(zeroHue).not.toBe(defaultHue);
		// Repeat calls hit the per-parameter cache (same array instance).
		expect(buildVariantLadder(base, 0, 5)).toBe(zeroHue);
		expect(buildVariantLadder(base, 28, 5)).toBe(defaultHue);
	});

	it("clamps out-of-range magnitudes into 0..45 hue / 0..15 lightness", () => {
		const base = "#5e8e99";
		// Negative → clamped to 0 → the lightness-only ladder (when lightness > 0).
		expect(buildVariantLadder(base, -10, 5)).toEqual(buildVariantLadder(base, 0, 5));
		// Beyond the caps → clamped to the caps.
		expect(buildVariantLadder(base, 999, 999)).toEqual(buildVariantLadder(base, 45, 15));
	});
});

describe("repairPageColors", () => {
	beforeEach(() => resetPageRepairState());

	it("(a) disabled returns base colors for every target", () => {
		const map = repairPageColors(["Alice", "Bella"], fixtureBase, {
			enabled: false,
			threshold: 12,
		});
		expect(map.get("Alice")).toBe(NEAR_A);
		expect(map.get("Bella")).toBe(NEAR_B);
	});

	it("(b) collision: first keeps its base, second shifts to a ladder variant clearing the floor", () => {
		// Premise: the two bases really do sit under the floor.
		const nearDelta = deltaE2000(srgbHexToCielab(NEAR_A), srgbHexToCielab(NEAR_B));
		expect(nearDelta).toBeLessThan(10);

		for (const threshold of [10, 12]) {
			const map = repairPageColors(["Alice", "Bella"], fixtureBase, {
				enabled: true,
				threshold,
			});
			expect(map.get("Alice")).toBe(NEAR_A);
			const shifted = map.get("Bella")!;
			expect(shifted).not.toBe(NEAR_B);
			// The shift is drawn from the second base's precomputed ladder...
			expect(buildVariantLadder(NEAR_B)).toContain(shifted);
			// ...and clears the floor against everything already assigned.
			expect(deltaE2000(srgbHexToCielab(NEAR_A), srgbHexToCielab(shifted))).toBeGreaterThanOrEqual(
				threshold,
			);
		}
	});

	it("(c) far bases keep their base colors", () => {
		// Premise: the bases clear the floor comfortably.
		const farDelta = deltaE2000(srgbHexToCielab(NEAR_A), srgbHexToCielab(FAR));
		expect(farDelta).toBeGreaterThanOrEqual(12);

		const map = repairPageColors(["Alice", "Clara"], fixtureBase, {
			enabled: true,
			threshold: 12,
		});
		expect(map.get("Alice")).toBe(NEAR_A);
		expect(map.get("Clara")).toBe(FAR);
	});

	it("(d) repeated targets share one color and never collide with themselves", () => {
		const map = repairPageColors(
			["Alice", "Alice", "Bella", "Alice"],
			fixtureBase,
			{ enabled: true, threshold: 12 },
		);
		expect(map.size).toBe(2);
		// The repeated target keeps its base color — repeats are not collisions.
		expect(map.get("Alice")).toBe(NEAR_A);
		// The distinct near-duplicate target still got repaired.
		expect(map.get("Bella")).not.toBe(NEAR_B);
	});

	it("(e) is deterministic: identical inputs produce identical maps", () => {
		const targets = ["Alice", "Bella", "Clara", "Bella", "Alice"];
		const first = repairPageColors(targets, fixtureBase, { enabled: true, threshold: 12 });
		const second = repairPageColors(targets, fixtureBase, { enabled: true, threshold: 12 });
		expect([...first.entries()]).toEqual([...second.entries()]);
	});

	it("(f) ladder exhaust: every target still gets a color and duplicates only follow exhaustion", () => {
		// Retuned ladder (±28° hue / ±5 L* rungs): this fixture's variant spacing
		// floor is ≈ 3.8, so threshold 6 (floor 3) is the calibrated stress case
		// (see ladder spacing below).
		resetPageRepairState();
		const base = "#e18da7";
		const threshold = 6;
		const ladder = buildVariantLadder(base);
		expect(ladder.length).toBeGreaterThan(10);

		// More same-base targets than base + ladder colors, so the exhaust
		// fallback has to engage.
		const targets = Array.from({ length: ladder.length + 3 }, (_, i) => `Target ${i}`);
		const map = repairPageColors(targets, () => base, { enabled: true, threshold });

		// Every target is assigned a color, and nothing outside base + ladder
		// is ever invented.
		expect(map.size).toBe(targets.length);
		const assignedColors = [...new Set(map.values())].map((hex) => hex.toLowerCase());
		for (const hex of assignedColors) {
			expect(hex === base || ladder.includes(hex)).toBe(true);
		}
		// Duplicates do happen under round-robin here (the fallback re-issues
		// cycle positions the ladder-clearing phase already took).
		expect(assignedColors.length).toBeLessThan(targets.length);

		// Pinned invariant: a repeated color is only ever issued to a target
		// whose ladder is exhausted — no ladder variant cleared the floor
		// against the colors assigned before it. The measured pairwise floor
		// for this fixture is ≈ 3.8 (variant spacing with the retuned ladder),
		// so distinct colors still respect (threshold - 3).
		let minPair = Infinity;
		for (let i = 0; i < assignedColors.length; i++) {
			for (let j = i + 1; j < assignedColors.length; j++) {
				const d = deltaE2000(
					srgbHexToCielab(assignedColors[i]!),
					srgbHexToCielab(assignedColors[j]!),
				);
				if (d < minPair) minPair = d;
			}
		}
		expect(minPair).toBeGreaterThanOrEqual(threshold - 3);

		const assignedLabs: Lab[] = [];
		const seen = new Set<string>();
		let duplicates = 0;
		for (let i = 0; i < targets.length; i++) {
			const hex = map.get(targets[i]!)!.toLowerCase();
			if (seen.has(hex)) {
				duplicates++;
				const nothingClears = ladder.every((candidate) =>
					assignedLabs.some((assigned) => deltaE2000(srgbHexToCielab(candidate), assigned) < threshold),
				);
				expect(nothingClears).toBe(true);
			}
			seen.add(hex);
			assignedLabs.push(srgbHexToCielab(hex));
		}
		expect(duplicates).toBeGreaterThan(0);
	});

	it("(g) exhaust fallback is deterministic and cycles [base, ...ladder] in order", () => {
		// Enough same-base targets to exhaust the ladder, wrap the cycle, and
		// keep going — proving position-based round-robin, not a maximin pick.
		resetPageRepairState();
		const base = "#e18da7";
		const threshold = 6;
		const ladder = buildVariantLadder(base);
		const cycle = [base, ...ladder];
		const targets = Array.from({ length: cycle.length * 2 }, (_, i) => `Target ${i}`);

		const first = repairPageColors(targets, () => base, { enabled: true, threshold });
		const second = repairPageColors(targets, () => base, { enabled: true, threshold });
		expect([...first.entries()]).toEqual([...second.entries()]);

		// Once the ladder exhausts (the base is re-issued), the exhaust suffix
		// walks the cycle in order and wraps only after the full cycle.
		const colors = targets.map((t) => first.get(t)!.toLowerCase());
		const firstExhaust = colors.indexOf(cycle[0]!.toLowerCase(), 1);
		expect(firstExhaust).toBeGreaterThan(0);
		for (let i = firstExhaust; i < targets.length; i++) {
			expect(colors[i]).toBe(cycle[(i - firstExhaust) % cycle.length]!.toLowerCase());
		}
	});

	it("handles a near-gray base with an empty ladder without failing", () => {
		const targets = ["G1", "G2", "G3"];
		const map = repairPageColors(targets, () => "#808080", { enabled: true, threshold: 12 });
		for (const target of targets) {
			expect(map.get(target)).toBeDefined();
		}
	});

	it("clamps the threshold into 6..20", () => {
		// Below the minimum: clamped to 6, so identical bases (ΔE00 = 0) repair.
		const sameBase = () => NEAR_A;
		const low = repairPageColors(["A", "B"], sameBase, { enabled: true, threshold: 0 });
		expect(low.get("A")).toBe(NEAR_A);
		expect(low.get("B")).not.toBe(NEAR_A);

		// Above the maximum: clamped to 20, so the far pair (ΔE00 ≈ 48.6) keeps
		// its bases instead of being split.
		const high = repairPageColors(["Alice", "Clara"], fixtureBase, {
			enabled: true,
			threshold: 999,
		});
		expect(high.get("Alice")).toBe(NEAR_A);
		expect(high.get("Clara")).toBe(FAR);
	});
});

/** Local hex→HSL helper for hue/saturation-preservation assertions. */
function srgbHexToHsl(hex: string): { h: number; s: number; l: number } {
	const [r, g, b] = parseHexRgb(hex);
	return rgbToHsl(r, g, b);
}

describe("ensureContrast", () => {
	beforeEach(() => resetPageRepairState());

	it("lifts a too-dark color to ≥4.5:1 on the dark background, hue/saturation preserved", () => {
		const dark = THEME_BACKGROUNDS.dark;
		// Premise: the fanned saturated blue slot is the user's complaint —
		// ≈2.5:1 on the stock dark background.
		expect(contrastRatio("#3d3df5", dark)).toBeLessThan(MIN_CONTRAST_RATIO);

		const fixed = ensureContrast("#3d3df5", dark);
		expect(contrastRatio(fixed, dark)).toBeGreaterThanOrEqual(MIN_CONTRAST_RATIO);

		const hslIn = srgbHexToHsl("#3d3df5");
		const hslOut = srgbHexToHsl(fixed);
		expect(Math.abs(hslIn.h - hslOut.h)).toBeLessThanOrEqual(1);
		expect(Math.abs(hslIn.s - hslOut.s)).toBeLessThanOrEqual(1.5);
		// Only lightness moved, and within the 0.15 (0..1 L) cap.
		expect(hslOut.l).toBeGreaterThan(hslIn.l);
		expect(hslOut.l - hslIn.l).toBeLessThanOrEqual(15 + 1e-9);
	});

	it("darkens a too-light color to ≥4.5:1 on the light background", () => {
		const light = THEME_BACKGROUNDS.light;
		// Premise: #d08080 is illegible white-on-white territory (≈3:1).
		expect(contrastRatio("#d08080", light)).toBeLessThan(MIN_CONTRAST_RATIO);

		const fixed = ensureContrast("#d08080", light);
		expect(contrastRatio(fixed, light)).toBeGreaterThanOrEqual(MIN_CONTRAST_RATIO);

		const hslIn = srgbHexToHsl("#d08080");
		const hslOut = srgbHexToHsl(fixed);
		expect(Math.abs(hslIn.h - hslOut.h)).toBeLessThanOrEqual(1);
		expect(Math.abs(hslIn.s - hslOut.s)).toBeLessThanOrEqual(1.5);
		expect(hslOut.l).toBeLessThan(hslIn.l);
		expect(hslIn.l - hslOut.l).toBeLessThanOrEqual(15 + 1e-9);
	});

	it("returns an already-passing color byte-identical", () => {
		expect(ensureContrast("#88c0d0", THEME_BACKGROUNDS.dark)).toBe("#88c0d0");
		expect(ensureContrast("#88c0d0", "#000000")).toBe("#88c0d0");
		expect(ensureContrast("#1e1e1e", THEME_BACKGROUNDS.light)).toBe("#1e1e1e");
	});

	it("returns the best attempt when the adjustment cap is hit", () => {
		// Saturated yellow cannot reach 4.5:1 vs white within the lightness cap;
		// the helper must still return its most-shifted attempt.
		const before = contrastRatio("#f5f53d", THEME_BACKGROUNDS.light);
		const capped = ensureContrast("#f5f53d", THEME_BACKGROUNDS.light);
		expect(contrastRatio(capped, THEME_BACKGROUNDS.light)).toBeGreaterThan(before);
		expect(contrastRatio(capped, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);
	});
});

describe("repairPageColors with conformBase (WCAG base conform)", () => {
	beforeEach(() => resetPageRepairState());

	const DARK_SLOT_BASES: Record<string, string> = {
		Alice: "#88c0d0", // already legible on dark (≈8.3:1) — must pass through
		Bella: "#bf616a", // ≈4.07:1 on dark — the failing slot
		Clara: "#3d3df5", // ≈2.53:1 on dark — badly failing slot
	};

	it("every returned color clears 4.5:1 vs the theme background, repair enabled and disabled", () => {
		const dark = THEME_BACKGROUNDS.dark;
		const base = (target: string) => DARK_SLOT_BASES[target] ?? NEAR_A;
		for (const enabled of [true, false]) {
			const map = repairPageColors(["Alice", "Bella", "Clara"], base, {
				enabled,
				threshold: 12,
				conformBase: (hex) => ensureContrast(hex, dark),
			});
			expect(map.size).toBe(3);
			for (const color of map.values()) {
				expect(contrastRatio(color, dark)).toBeGreaterThanOrEqual(MIN_CONTRAST_RATIO);
			}
			// The conform really rewrote the failing slots — not a vacuous pass.
			expect(map.get("Bella")).not.toBe("#bf616a");
			expect(map.get("Clara")).not.toBe("#3d3df5");
			// The passing slot keeps its base color (conform is a no-op there).
			expect(map.get("Alice")).toBe("#88c0d0");
		}
	});

	it("meetsContrast gate: rungs 1–2 rejected, rung 3 accepted ⇒ rung 3 chosen", () => {
		// Threshold 10: the NEAR_A/NEAR_B bases sit ΔE00 ≈ 6.9 apart, so Bella's
		// base fails the floor and the ladder walk engages.
		const threshold = 10;
		const ladder = buildVariantLadder(NEAR_B);
		const clearing = ladder.filter(
			(hex) => deltaE2000(srgbHexToCielab(hex), srgbHexToCielab(NEAR_A)) >= threshold,
		);
		expect(clearing.length).toBeGreaterThanOrEqual(3);

		// Premise: without any gate the pick is the first floor-clearing rung.
		const noGate = repairPageColors(["Alice", "Bella"], fixtureBase, {
			enabled: true,
			threshold,
		});
		expect(noGate.get("Bella")).toBe(clearing[0]);

		// Reject the first two floor-clearing rungs ("rungs 1–2"); the walk
		// must advance to the third ("rung 3"), not degrade or drift.
		const rejected = new Set(clearing.slice(0, 2));
		const gated = repairPageColors(["Alice", "Bella"], fixtureBase, {
			enabled: true,
			threshold,
			meetsContrast: (hex) => !rejected.has(hex),
		});
		expect(gated.get("Bella")).toBe(clearing[2]);
	});

	it("meetsContrast gate rejecting EVERY rung degrades to the first floor-clearing entry", () => {
		const threshold = 10;
		const gated = repairPageColors(["Alice", "Bella"], fixtureBase, {
			enabled: true,
			threshold,
			meetsContrast: () => false,
		});
		const firstClearing = buildVariantLadder(NEAR_B).find(
			(hex) => deltaE2000(srgbHexToCielab(hex), srgbHexToCielab(NEAR_A)) >= threshold,
		);
		expect(gated.get("Bella")).toBe(firstClearing);
	});

	it("4.5:1 gate + conformBase does not systematically reject whole ladders", () => {
		const dark = THEME_BACKGROUNDS.dark;
		const gate = (hex: string) => contrastRatio(hex, dark) >= MIN_CONTRAST_RATIO;
		// Same-base pairs force the variant ladder into play; every issued
		// color must still pass the gate — i.e. the gate found passing rungs
		// instead of degrading past it (bases span nord dark's palette).
		const bases = ["#88c0d0", "#bf616a", "#a3be8c", "#b48ead", "#8fbcbb"];
		for (const base of bases) {
			const map = repairPageColors(["P1", "P2"], () => base, {
				enabled: true,
				threshold: 6,
				meetsContrast: gate,
				conformBase: (hex) => ensureContrast(hex, dark),
			});
			for (const color of map.values()) {
				expect(gate(color)).toBe(true);
			}
			// The second same-base target really moved off the shared base —
			// the ladder (not the base) supplied its color.
			expect(map.get("P2")).not.toBe(map.get("P1"));
		}
	});
});


