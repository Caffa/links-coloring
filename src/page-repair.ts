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
 * Repaired variants are display-only: color caches keep WCAG-conformed base colors.
 */

import {
	type Lab,
	cielabToSrgbHex,
	contrastRatio,
	deltaE2000,
	parseHexRgb,
	resetColorDistances,
	srgbHexToCielab,
} from "./color-distance";
import { hslToRgb, rgbToHex, rgbToHsl } from "./color-utils";
import { LRUCache } from "./lru-cache";

/** Clamp range for the ΔE00 repair threshold (settings validation happens here too). */
export const MIN_REPAIR_THRESHOLD = 6;
export const MAX_REPAIR_THRESHOLD = 20;

/**
 * Clamp range for the repair-variant hue shift in degrees. 0 = lightness-only
 * repair (pure palette hue preserved); the shipped default is 28°.
 */
export const DEFAULT_REPAIR_HUE_SHIFT_MAX = 28;
export const MAX_REPAIR_HUE_SHIFT = 45;
/** Clamp range for the repair-variant lightness shift (L* units). */
export const DEFAULT_REPAIR_LIGHTNESS_SHIFT_MAX = 5;
export const MAX_REPAIR_LIGHTNESS_SHIFT = 15;
/** Clamp range for the WCAG contrast floor (settings validation happens here too). */
export const MIN_CONTRAST_FLOOR = 1.5;
export const MAX_CONTRAST_FLOOR = 7.0;

export interface RepairOptions {
	/** ΔE00 floor between co-visible link colors (clamped to 6..20). */
	threshold: number;
	/** When false, every target renders its base color unchanged. */
	enabled: boolean;
	/**
	 * Optional legibility gate for repair variants (not the base colors):
	 * a candidate must satisfy this — e.g. WCAG contrast against the note
	 * background — in addition to clearing the ΔE00 floor. When every
	 * floor-clearing candidate is rejected, selection degrades gracefully
	 * back to the best floor-clearing candidate (contrast unchecked).
	 */
	meetsContrast?: (hex: string) => boolean;
	/**
	 * Optional legibility conform applied to every target's BASE color before
	 * the distinctness walk (and to base colors on the disabled fast path, so
	 * it also covers painting without repair). Contrast-only fixing; the walk
	 * then treats the conformed color as the page's base.
	 */
	conformBase?: (hex: string) => string;
	/**
	 * Max hue rotation (degrees, clamped 0..MAX_REPAIR_HUE_SHIFT) of the
	 * variant ladder; 0 keeps the pure palette hue (lightness-only repair).
	 * Defaults to the shipped DEFAULT_REPAIR_HUE_SHIFT_MAX.
	 */
	hueShiftMax?: number;
	/**
	 * Max lightness shift (L* units, clamped 0..MAX_REPAIR_LIGHTNESS_SHIFT) of
	 * the variant ladder. Defaults to the shipped
	 * DEFAULT_REPAIR_LIGHTNESS_SHIFT_MAX.
	 */
	lightnessShiftMax?: number;
}

// Variant ladders per base hex; cleared together with the Lab conversion cache.
const ladderCache = new LRUCache<string, string[]>({ maxSize: 256 });

/** Clear the repair module's caches (variant ladders + hex→Lab conversions). */
export function resetPageRepairState(): void {
	resetColorDistances();
	ladderCache.clear();
}

/**
 * WCAG minimum contrast for repaired link colors against the note background
 * (AA for normal text; the note background is sampled per theme below).
 */
export const MIN_CONTRAST_RATIO = 4.5;

/**
 * Fallback note backgrounds used by the contrast gate (Obsidian defaults).
 * The plugin only ever reads the binary body theme class, so exact background
 * sampling is out of reach; these are the stock dark/light values.
 */
export const THEME_BACKGROUNDS = { dark: "#1e1e1e", light: "#ffffff" } as const;

// Search grid for ensureContrast: fixed lightness steps (HSL 0..100 scale,
// the space the variant code in color-utils works in), capped at 0.15 on the
// 0..1 scale so legibility fixing never repaints a link wholesale.
const CONTRAST_FIX_LIGHTNESS_STEP = 2;
const MAX_CONTRAST_LIGHTNESS_SHIFT = 15;

/**
 * WCAG legibility conform: return `hex` unchanged when it already meets
 * `floor` contrast against `backgroundHex`; otherwise step its HSL lightness
 * toward light (dark background) or dark (light background) — hue and
 * saturation untouched, HSL conversions always land in gamut — until the
 * floor is met. When MAX_CONTRAST_LIGHTNESS_SHIFT is exhausted first, return
 * the best (most-shifted) attempt. Pure.
 */
export function ensureContrast(
	hex: string,
	backgroundHex: string,
	floor: number = MIN_CONTRAST_RATIO,
): string {
	if (contrastRatio(hex, backgroundHex) >= floor) return hex;

	const hsl = rgbToHsl(...parseHexRgb(hex));
	const candidate = (shift: number): string => {
		const out = hslToRgb(
			hsl.h,
			hsl.s,
			Math.max(0, Math.min(100, hsl.l + shift)),
		);
		return rgbToHex(out.r, out.g, out.b);
	};

	// Follow the direction with the larger first-step contrast gain so that
	// both themes are covered deterministically (no luminance thresholds).
	const startShift =
		contrastRatio(candidate(CONTRAST_FIX_LIGHTNESS_STEP), backgroundHex) >=
		contrastRatio(candidate(-CONTRAST_FIX_LIGHTNESS_STEP), backgroundHex)
			? CONTRAST_FIX_LIGHTNESS_STEP
			: -CONTRAST_FIX_LIGHTNESS_STEP;

	const maxSteps = Math.floor(MAX_CONTRAST_LIGHTNESS_SHIFT / CONTRAST_FIX_LIGHTNESS_STEP);
	let best = hex;
	for (let step = 1; step <= maxSteps; step++) {
		best = candidate(startShift * step);
		if (contrastRatio(best, backgroundHex) >= floor) return best;
	}
	return best;
}

// Candidate perturbations for a base color: a*/b* (hue) rotations at fixed
// lightness steps. Lightness deltas are Oklab-ish 0..1 steps scaled to L*
// units (0.05 → 5 L*). Deterministic, theme-independent, and small by design:
// variants stay recognizable as the base color (contrast, if not handled by
// the meetsContrast gate, is no longer allowed to wander). The rotation and
// shift magnitudes are parameterized (settings-driven); the defaults
// reproduce the shipped [-28,-14,0,14,28]° / [-0.05,0,0.05] ladder.

// Skip candidates whose RGB channels nearly collapse into each other (grays).
const MIN_RGB_SPREAD = 12;

/**
 * Precomputed variant ladder for a base hex: in-gamut sRGB variants of the
 * base color, de-duplicated, ordered by ascending CIEDE2000 distance from
 * the base (ties broken lexicographically for determinism). Near-gray
 * candidates are skipped. Cached per base hex.
 */
export function buildVariantLadder(
	baseHex: string,
	hueShiftMax: number = DEFAULT_REPAIR_HUE_SHIFT_MAX,
	lightnessShiftMax: number = DEFAULT_REPAIR_LIGHTNESS_SHIFT_MAX,
): string[] {
	const key = baseHex.toLowerCase();
	// Clamp the settings-driven magnitudes so out-of-range values (direct
	// data.json edits) can't repaint links wholesale.
	const hueMax = Math.min(MAX_REPAIR_HUE_SHIFT, Math.max(0, hueShiftMax));
	const lightMax = Math.min(MAX_REPAIR_LIGHTNESS_SHIFT, Math.max(0, lightnessShiftMax));
	const cacheKey = `${key}|${hueMax}|${lightMax}`;
	const cached = ladderCache.get(cacheKey);
	if (cached) return cached;

	// Symmetric rungs around 0; a 0 hue shift yields the lightness-only ladder
	// (pure palette hue preserved), and a 0 lightness shift yields the
	// hue-only ladder.
	const hueRotations = hueMax === 0 ? [0] : [-hueMax, -hueMax / 2, 0, hueMax / 2, hueMax];
	const lightnessDeltas = lightMax === 0 ? [0] : [-lightMax / 100, 0, lightMax / 100];

	const base = srgbHexToCielab(key);
	const candidates = new Map<string, number>();
	for (const lightnessDelta of lightnessDeltas) {
		for (const hueRotation of hueRotations) {
			const hex = perturbedHex(base, hueRotation, lightnessDelta);
			if (!hex || hex === key) continue;
			candidates.set(hex, deltaE2000(srgbHexToCielab(hex), base));
		}
	}

	const ladder = [...candidates.entries()]
		.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
		.map(([hex]) => hex);
	ladderCache.set(cacheKey, ladder);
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
 * share one color and never collide with themselves). Optional `conformBase`
 * rewrites each target's base color (e.g. WCAG legibility conform) before any
 * comparison; with repair disabled the conformed base colors are returned
 * directly. With repair enabled,
 * targets are walked in order: a target keeps its base color when that color
 * clears the ΔE00 floor against every already-assigned color; otherwise it
 * takes the first ladder variant that clears the floor and an optional
 * contrast gate, or — when every gate-passing candidate fails the floor — the
 * best floor-clearing variant (contrast unchecked), or — when no ladder
 * entry clears it — the next color in a deterministic round-robin over
 * [base, ...ladder] (position tracked per base in exhaustCounts), so a color
 * repeats only after the full base + ladder cycle has been used.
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
		for (const target of ordered) {
			// Non-repair paint path: base colors still go through the optional
			// legibility conform so the contrast guarantee holds without repair.
			finalColors.set(
				target,
				opts.conformBase ? opts.conformBase(getBaseColor(target)) : getBaseColor(target),
			);
		}
		return finalColors;
	}

	const assignedLabs: Lab[] = [];
	// Per base hex: how many targets already fell through to the exhausted-
	// ladder fallback, i.e. the round-robin position into [base, ...ladder].
	const exhaustCounts = new Map<string, number>();
	for (const target of ordered) {
		// Conform the base BEFORE the distinctness walk: the walk, ladder
		// selection, and round-robin all operate on the conformed color.
		const base = opts.conformBase ? opts.conformBase(getBaseColor(target)) : getBaseColor(target);
		const baseLab = srgbHexToCielab(base);
		if (clearsFloor(baseLab, assignedLabs, threshold)) {
			assignedLabs.push(baseLab);
			finalColors.set(target, base);
			continue;
		}
		const key = base.toLowerCase();
		const ladder = buildVariantLadder(key, opts.hueShiftMax, opts.lightnessShiftMax);
		const exhaustCount = exhaustCounts.get(key) ?? 0;
		// First ladder entry that clears the ΔE00 floor AND the optional
		// contrast gate; when contrast rejects every floor-clearing entry,
		// degrade gracefully to the best floor-clearing entry (contrast
		// unchecked); only when nothing clears the floor fall through to the
		// deterministic round-robin over [base, ...ladder].
		let variant = ladder.find(
			(candidate) =>
				clearsFloor(srgbHexToCielab(candidate), assignedLabs, threshold) &&
				(!opts.meetsContrast || opts.meetsContrast(candidate)),
		);
		if (variant === undefined) {
			variant = ladder.find((candidate) =>
				clearsFloor(srgbHexToCielab(candidate), assignedLabs, threshold),
			);
		}
		if (variant === undefined) {
			variant = roundRobinVariant(base, ladder, exhaustCount);
			exhaustCounts.set(key, exhaustCount + 1);
		}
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
 * Deterministic round-robin for an exhausted ladder: the Nth exhausted target
 * with this base (N = count of earlier exhausted targets for the same base
 * within one repairPageColors call) takes color N of [base, ...ladder], so a
 * color repeats only after the full base + ladder cycle has been used. O(1)
 * per target. Falls back to the base itself when the ladder is empty (e.g.
 * near-gray base colors).
 */
function roundRobinVariant(baseHex: string, ladder: string[], exhaustCount: number): string {
	const index = exhaustCount % (ladder.length + 1);
	return index === 0 ? baseHex : ladder[index - 1]!;
}
