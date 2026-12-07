/**
 * sRGB → CIELAB (D65) conversion and the CIEDE2000 color-difference metric,
 * hand-rolled (no npm dependencies).
 *
 * Used by the per-page collision repair (src/page-repair.ts) to measure how
 * perceptually close two link colors look. See
 * research/perceptual-link-color-distinctness-2026-12-05.md for why ΔE00 and
 * the thresholds involved.
 *
 * Performance: hex → Lab conversions are memoized in an LRU cache. A cache
 * hit returns the SAME triple (no new allocation) — callers must treat
 * returned Lab arrays as read-only.
 */

import { LRUCache } from "./lru-cache";

export type Lab = [number, number, number];

const labCache = new LRUCache<string, Lab>({ maxSize: 1024 });

/** Clear the memoized hex → Lab conversions (keeps memory bounded on unload/reset). */
export function resetColorDistances(): void {
	labCache.clear();
}

// D65 white point for the sRGB matrix below (2° observer).
const WHITE_X = 0.95047;
const WHITE_Y = 1.0;
const WHITE_Z = 1.08883;

// CIE Lab constants
const EPSILON = 216 / 24389;
const KAPPA = 24389 / 27;

export function parseHexRgb(hex: string): [number, number, number] {
	const h = hex.replace("#", "");
	return [
		parseInt(h.substring(0, 2), 16),
		parseInt(h.substring(2, 4), 16),
		parseInt(h.substring(4, 6), 16),
	];
}

function srgbChannelToLinear(channel: number): number {
	const v = channel / 255;
	return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** Convert an sRGB hex (#rrggbb) to a D65 CIELAB triple [L*, a*, b*]. */
export function srgbHexToCielab(hex: string): Lab {
	const cached = labCache.get(hex);
	if (cached) return cached;

	const [r, g, b] = parseHexRgb(hex);
	const linearR = srgbChannelToLinear(r);
	const linearG = srgbChannelToLinear(g);
	const linearB = srgbChannelToLinear(b);

	// Linear sRGB → XYZ (D65), normalized by the white point.
	const x = (0.4124564 * linearR + 0.3575761 * linearG + 0.1804375 * linearB) / WHITE_X;
	const y = (0.2126729 * linearR + 0.7151522 * linearG + 0.0721750 * linearB) / WHITE_Y;
	const z = (0.0193339 * linearR + 0.1191920 * linearG + 0.9503041 * linearB) / WHITE_Z;

	const lab = xyzToLab(x, y, z);
	labCache.set(hex, lab);
	return lab;
}

function labF(t: number): number {
	return t > EPSILON ? Math.cbrt(t) : (KAPPA * t + 16) / 116;
}

function xyzToLab(x: number, y: number, z: number): Lab {
	const fx = labF(x);
	const fy = labF(y);
	const fz = labF(z);
	return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/**
 * Inverse of srgbHexToCielab: Lab → sRGB hex.
 * Returns null when the color falls outside the sRGB gamut (small numerical
 * slack is clamped), so variant generation can keep in-gam candidates only.
 */
export function cielabToSrgbHex(lab: Lab): string | null {
	const [L, a, b] = lab;
	const fy = (L + 16) / 116;
	const fx = fy + a / 500;
	const fz = fy - b / 200;

	const yr = L > KAPPA * EPSILON ? fy * fy * fy : L / KAPPA;
	const xr = fx * fx * fx > EPSILON ? fx * fx * fx : (116 * fx - 16) / KAPPA;
	const zr = fz * fz * fz > EPSILON ? fz * fz * fz : (116 * fz - 16) / KAPPA;

	const bigX = xr * WHITE_X;
	const bigY = yr * WHITE_Y;
	const bigZ = zr * WHITE_Z;

	const linearR = 3.2404542 * bigX - 1.5371385 * bigY - 0.4985314 * bigZ;
	const linearG = -0.9692660 * bigX + 1.8760108 * bigY + 0.0415560 * bigZ;
	const linearB = 0.0556434 * bigX - 0.2040259 * bigY + 1.0572252 * bigZ;

	const GAMUT_EPS = 1e-4;
	if (
		linearR < -GAMUT_EPS || linearR > 1 + GAMUT_EPS ||
		linearG < -GAMUT_EPS || linearG > 1 + GAMUT_EPS ||
		linearB < -GAMUT_EPS || linearB > 1 + GAMUT_EPS
	) {
		return null;
	}

	const toChannel = (v: number) => {
		const clamped = Math.max(0, Math.min(1, v));
		const srgb = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
		return Math.round(srgb * 255);
	};

	const toHex = (n: number) => n.toString(16).padStart(2, "0");
	return "#" + toHex(toChannel(linearR)) + toHex(toChannel(linearG)) + toHex(toChannel(linearB));
}

/**
 * WCAG 2.x relative luminance of an sRGB hex (#rrggbb): R/G/B are
 * linearized, then combined as L = 0.2126R + 0.7152G + 0.0722B. Used by the
 * repair pass's contrast guard (a distinctness-metric variant can still be
 * illegible against the note background).
 */
export function srgbHexToRelativeLuminance(hex: string): number {
	const [r, g, b] = parseHexRgb(hex);
	return (
		0.2126 * srgbChannelToLinear(r) +
		0.7152 * srgbChannelToLinear(g) +
		0.0722 * srgbChannelToLinear(b)
	);
}

/**
 * WCAG contrast ratio between two sRGB hex colors (1..21), computed with the
 * lighter luminance in the numerator: (L1 + 0.05) / (L2 + 0.05).
 */
export function contrastRatio(hexA: string, hexB: string): number {
	const luminanceA = srgbHexToRelativeLuminance(hexA);
	const luminanceB = srgbHexToRelativeLuminance(hexB);
	const lighter = Math.max(luminanceA, luminanceB);
	const darker = Math.min(luminanceA, luminanceB);
	return (lighter + 0.05) / (darker + 0.05);
}

/**
 * CIEDE2000 color difference (Sharma, Wu & Dalal 2005 formulation) with the
 * parametric factors kL = kC = kH = 1.
 */
export function deltaE2000(lab1: Lab, lab2: Lab): number {
	const [L1, a1, b1] = lab1;
	const [L2, a2, b2] = lab2;

	const C1 = Math.sqrt(a1 * a1 + b1 * b1);
	const C2 = Math.sqrt(a2 * a2 + b2 * b2);
	const Cbar = (C1 + C2) / 2;
	const Cbar7 = Math.pow(Cbar, 7);
	const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + Math.pow(25, 7))));

	const a1p = (1 + G) * a1;
	const a2p = (1 + G) * a2;
	const C1p = Math.sqrt(a1p * a1p + b1 * b1);
	const C2p = Math.sqrt(a2p * a2p + b2 * b2);

	const h1p = hueDegrees(b1, a1p);
	const h2p = hueDegrees(b2, a2p);

	const dLp = L2 - L1;
	const dCp = C2p - C1p;

	let dhp = 0;
	if (C1p * C2p !== 0) {
		dhp = h2p - h1p;
		if (dhp > 180) dhp -= 360;
		else if (dhp < -180) dhp += 360;
	}
	const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * (Math.PI / 180));

	const Lbarp = (L1 + L2) / 2;
	const Cbarp = (C1p + C2p) / 2;

	// Mean hue: Sharma's convention when C1p * C2p = 0 is h1p + h2p (no halving).
	let hbarp = h1p + h2p;
	if (C1p * C2p !== 0) {
		hbarp /= 2;
		if (Math.abs(h1p - h2p) > 180) {
			if (h1p + h2p < 360) hbarp += 180;
			else hbarp -= 180;
		}
	}

	const T =
		1 -
		0.17 * cosDegrees(hbarp - 30) +
		0.24 * cosDegrees(2 * hbarp) +
		0.32 * cosDegrees(3 * hbarp + 6) -
		0.2 * cosDegrees(4 * hbarp - 63);
	const dTheta = 30 * Math.exp(-Math.pow((hbarp - 275) / 25, 2));
	const Cbarp7 = Math.pow(Cbarp, 7);
	const RC = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + Math.pow(25, 7)));
	const SL =
		1 + (0.015 * Math.pow(Lbarp - 50, 2)) / Math.sqrt(20 + Math.pow(Lbarp - 50, 2));
	const SC = 1 + 0.045 * Cbarp;
	const SH = 1 + 0.015 * Cbarp * T;
	const RT = -Math.sin(2 * dTheta * (Math.PI / 180)) * RC;

	const termL = dLp / SL;
	const termC = dCp / SC;
	const termH = dHp / SH;
	return Math.sqrt(termL * termL + termC * termC + termH * termH + RT * termC * termH);
}

/** Hue angle in degrees [0, 360); 0 when both components are zero. */
function hueDegrees(b: number, aPrime: number): number {
	if (b === 0 && aPrime === 0) return 0;
	const deg = Math.atan2(b, aPrime) * (180 / Math.PI);
	return deg >= 0 ? deg : deg + 360;
}

function cosDegrees(deg: number): number {
	return Math.cos((deg * Math.PI) / 180);
}
