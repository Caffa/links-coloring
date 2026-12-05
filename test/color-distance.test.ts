/**
 * Tests for the hand-rolled color-distance module: sRGB→CIELAB conversion
 * sanity against published Lab values, and CIEDE2000 against test vectors
 * from Sharma, Wu & Dalal (2005), "The CIEDE2000 Color-Difference Formula:
 * Implementation Notes...".
 */
import { describe, expect, it } from "vitest";
import { cielabToSrgbHex, deltaE2000, srgbHexToCielab } from "../src/color-distance";

describe("srgbHexToCielab", () => {
	it("converts white to Lab (100, 0, 0) within 0.5", () => {
		const lab = srgbHexToCielab("#ffffff");
		expect(Math.abs(lab[0] - 100)).toBeLessThanOrEqual(0.5);
		expect(Math.abs(lab[1])).toBeLessThanOrEqual(0.5);
		expect(Math.abs(lab[2])).toBeLessThanOrEqual(0.5);
	});

	it("converts black to Lab (0, 0, 0) within 0.5", () => {
		const lab = srgbHexToCielab("#000000");
		expect(Math.abs(lab[0])).toBeLessThanOrEqual(0.5);
		expect(Math.abs(lab[1])).toBeLessThanOrEqual(0.5);
		expect(Math.abs(lab[2])).toBeLessThanOrEqual(0.5);
	});

	it("converts pure red to its published D65 Lab value within 0.5", () => {
		// Published sRGB (D65, 2°) Lab for #ff0000.
		const lab = srgbHexToCielab("#ff0000");
		expect(Math.abs(lab[0] - 53.2408)).toBeLessThanOrEqual(0.5);
		expect(Math.abs(lab[1] - 80.0925)).toBeLessThanOrEqual(0.5);
		expect(Math.abs(lab[2] - 67.2032)).toBeLessThanOrEqual(0.5);
	});

	it("returns the same cached triple on repeated calls (no reallocation)", () => {
		const first = srgbHexToCielab("#123456");
		const second = srgbHexToCielab("#123456");
		expect(second).toBe(first);
	});
});

describe("cielabToSrgbHex", () => {
	it("round-trips palette hexes exactly", () => {
		for (const hex of ["#88C0D0", "#BF616A", "#e18da7", "#31b4d1", "#FF5252", "#00c290"]) {
			expect(cielabToSrgbHex(srgbHexToCielab(hex))).toBe(hex.toLowerCase());
		}
	});

	it("returns null outside the sRGB gamut", () => {
		// Saturated green at very low lightness has no sRGB representation.
		expect(cielabToSrgbHex([10, -60, 40])).toBeNull();
	});
});

describe("deltaE2000 (Sharma test vectors)", () => {
	type Vector = { lab1: [number, number, number]; lab2: [number, number, number]; expected: number };

	// First four pairs of the official CIEDE2000 test data (Sharma et al.).
	// Note: pair 4 uses the published b1 = -84.2814 (the brief's -84.4968 was
	// a typo in the quoted vector; the official data file pairs a1=-1.3802
	// with b1=-84.2814 and reports 1.0000).
	const vectors: Vector[] = [
		{ lab1: [50, 2.6772, -79.7751], lab2: [50, 0, -82.7485], expected: 2.0425 },
		{ lab1: [50, 3.1571, -77.2803], lab2: [50, 0, -82.7485], expected: 2.8615 },
		{ lab1: [50, 2.8361, -74.02], lab2: [50, 0, -82.7485], expected: 3.4412 },
		{ lab1: [50, -1.3802, -84.2814], lab2: [50, 0, -82.7485], expected: 1.0 },
	];

	for (const [i, vector] of vectors.entries()) {
		it(`matches Sharma pair ${i + 1} within 0.02`, () => {
			const result = deltaE2000(vector.lab1, vector.lab2);
			expect(Math.abs(result - vector.expected)).toBeLessThanOrEqual(0.02);
		});
	}

	it("is zero for identical colors and symmetric", () => {
		const lab = srgbHexToCielab("#88C0D0");
		expect(deltaE2000(lab, lab)).toBe(0);
		expect(deltaE2000(lab, [50, 10, -10])).toBeCloseTo(deltaE2000([50, 10, -10], lab), 10);
	});
});
