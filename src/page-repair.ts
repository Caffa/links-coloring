/**
 * Per-page collision repair.
 *
 * The plugin colors links deterministically by target name, so two different
 * targets can land within a perceptual look-alike range just because they
 * share a page. This module repairs those collisions at render time: walk
 * the page's unique targets in document order, and when a target's base
 * color sits under a CIEDE2000 ΔE00 floor against any already-assigned
 * color, shift that link to the nearest precomputed variant of its base that
 * clears the floor. Earlier links always keep their base color. See
 * research/perceptual-link-color-distinctness-2026-12-05.md ("Rank 1: stable
 * base colour + deterministic per-page repair").
 *
 * Repaired variants are display-only: color caches keep base colors.
 */

import {
	type Lab,
	cielabToSrgbHex,
	deltaE2000,
	resetColorDistances,
	srgbHexToCielab,
} from "./color-distance";
import { LRUCache } from "./lru-cache";

/** Clamp range for the ΔE00 repair threshold (settings validation happens here too). */
export const MIN_REPAIR_THRESHOLD = 6;
export const MAX_REPAIR_THRESHOLD = 20;

export interface RepairOptions {
	/** ΔE00 floor between co-visible link colors (clamped to 6..20). */
	threshold: number;
	/** When false, every target renders its base color unchanged. */
	enabled: boolean;
}

// Variant ladders per base hex; cleared together with the Lab conversion cache.
const ladderCache = new LRUCache<string, string[]>({ maxSize: 256 });

/** Clear the repair module's caches (variant ladders + hex→Lab conversions). */
export function resetPageRepairState(): void {
	resetColorDistances();
	ladderCache.clear();
}

// Candidate perturbations for a base color: a*/b* (hue) rotations at fixed
// lightness steps. Lightness deltas are Oklab-ish 0..1 steps scaled to L*
// units (0.12 → 12 L*). Deterministic, theme-independent.
const HUE_ROTATIONS_DEG = [-60, -48, -36, -24, -12, 0, 12, 24, 36, 48, 60];
const LIGHTNESS_DELTAS = [-0.24, -0.12, 0.12, 0.24];

// Skip candidates whose RGB channels nearly collapse into each other (grays).
const MIN_RGB_SPREAD = 12;

/**
 * Precomputed variant ladder for a base hex: in-gamut sRGB variants of the
 * base color, de-duplicated, ordered by ascending CIEDE2000 distance from
 * the base (ties broken lexicographically for determinism). Near-gray
 * candidates are skipped. Cached per base hex.
 */
export function buildVariantLadder(baseHex: string): string[] {
	const key = baseHex.toLowerCase();
	const cached = ladderCache.get(key);
	if (cached) return cached;

	const base = srgbHexToCielab(key);
	const candidates = new Map<string, number>();
	for (const lightnessDelta of LIGHTNESS_DELTAS) {
		for (const hueRotation of HUE_ROTATIONS_DEG) {
			const hex = perturbedHex(base, hueRotation, lightnessDelta);
			if (!hex || hex === key) continue;
			candidates.set(hex, deltaE2000(srgbHexToCielab(hex), base));
		}
	}

	const ladder = [...candidates.entries()]
		.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
		.map(([hex]) => hex);
	ladderCache.set(key, ladder);
	return ladder;
}

/** Rotate the a/b chroma vector by hueRotation degrees and shift L* by lightnessDelta × 100. */
function perturbedHex(base: Lab, hueRotationDeg: number, lightnessDelta: number): string | null {
	const [L, a, b] = base;
	const chroma = Math.sqrt(a * a + b * b);
	const hue = Math.atan2(b, a) + (hueRotationDeg * Math.PI) / 180;
	const shifted: Lab = [
		Math.max(0, Math.min(100, L + lightnessDelta * 100)),
		chroma * Math.cos(hue),
		chroma * Math.sin(hue),
	];

	const hex = cielabToSrgbHex(shifted);
	if (!hex) return null;
	if (isNearGray(hex)) return null;
	return hex;
}

function isNearGray(hex: string): boolean {
	const h = hex.replace("#", "");
	const r = parseInt(h.substring(0, 2), 16);
	const g = parseInt(h.substring(2, 4), 16);
	const b = parseInt(h.substring(4, 6), 16);
	return Math.max(r, g, b) - Math.min(r, g, b) < MIN_RGB_SPREAD;
}

/**
 * Assign final display colors for one page: pure and deterministic.
 *
 * Targets are de-duplicated keeping first-occurrence order (identical targets
 * share one color and never collide with themselves). With repair enabled,
 * targets are walked in order: a target keeps its base color when that color
 * clears the ΔE00 floor against every already-assigned color; otherwise it
 * takes the first ladder variant that clears the floor, or — when the ladder
 * is exhausted — the ladder entry maximizing its minimum ΔE00 to the assigned
 * colors (first entry wins ties).
 */
export function repairPageColors(
	targets: string[],
	getBaseColor: (target: string) => string,
	opts: RepairOptions,
): Map<string, string> {
	const threshold = Math.min(MAX_REPAIR_THRESHOLD, Math.max(MIN_REPAIR_THRESHOLD, opts.threshold));

	const ordered: string[] = [];
	const seen = new Set<string>();
	for (const target of targets) {
		if (seen.has(target)) continue;
		seen.add(target);
		ordered.push(target);
	}

	const finalColors = new Map<string, string>();
	if (!opts.enabled) {
		for (const target of ordered) finalColors.set(target, getBaseColor(target));
		return finalColors;
	}

	const assignedLabs: Lab[] = [];
	for (const target of ordered) {
		const base = getBaseColor(target);
		const baseLab = srgbHexToCielab(base);
		if (clearsFloor(baseLab, assignedLabs, threshold)) {
			assignedLabs.push(baseLab);
			finalColors.set(target, base);
			continue;
		}
		const variant = pickVariant(base, assignedLabs, threshold);
		assignedLabs.push(srgbHexToCielab(variant));
		finalColors.set(target, variant);
	}
	return finalColors;
}

function clearsFloor(lab: Lab, assignedLabs: Lab[], threshold: number): boolean {
	for (const assigned of assignedLabs) {
		if (deltaE2000(lab, assigned) < threshold) return false;
	}
	return true;
}

/**
 * Walk the base's ladder (nearest variant first) and return the first entry
 * clearing the floor against every assigned color. When none qualifies,
 * return the entry maximizing its minimum ΔE00 to the assigned colors — a
 * best-effort maximin for the exhausted-ladder case. Falls back to the base
 * itself when the ladder is empty (e.g. near-gray base colors).
 */
function pickVariant(baseHex: string, assignedLabs: Lab[], threshold: number): string {
	const ladder = buildVariantLadder(baseHex);
	for (const candidate of ladder) {
		if (clearsFloor(srgbHexToCielab(candidate), assignedLabs, threshold)) return candidate;
	}

	let best = baseHex;
	let bestScore = -1;
	for (const candidate of ladder) {
		const candidateLab = srgbHexToCielab(candidate);
		let minDelta = Infinity;
		for (const assigned of assignedLabs) {
			const d = deltaE2000(candidateLab, assigned);
			if (d < minDelta) minDelta = d;
		}
		if (minDelta > bestScore) {
			bestScore = minDelta;
			best = candidate;
		}
	}
	return best;
}
