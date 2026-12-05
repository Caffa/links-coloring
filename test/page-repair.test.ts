/**
 * Tests for per-page collision repair (src/page-repair.ts).
 *
 * Fixture colors are drawn from the real PALETTES: the near pair is nord
 * dark's #88C0D0 / #8FBCBB (the palette's own closest pair, ΔE00 ≈ 6.9 — the
 * risky pair flagged in research/perceptual-link-color-distinctness-2026-12-05.md),
 * and the far pair #88C0D0 / #BF616A (ΔE00 ≈ 48.6).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { type Lab, deltaE2000, srgbHexToCielab } from "../src/color-distance";
import {
	buildVariantLadder,
	repairPageColors,
	resetPageRepairState,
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
		// #e18da7's ladder spacing stays ≥ 4, so threshold 6 (floor 4) is the
		// calibrated stress case for this fixture (see ladder spacing below).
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
		// for this fixture is ≈ 4.16 (ladder spacing ≥ 4), so distinct colors
		// still respect (threshold - 2).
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
		expect(minPair).toBeGreaterThanOrEqual(threshold - 2);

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
