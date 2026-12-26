/**
 * Unresolved-link muting (pure — no Obsidian imports, unit-testable).
 *
 * Deliberate created-vs-unresolved separation: unresolved targets keep their
 * hashed hue but lose saturation (the "same hue, quieter" look), while the
 * WCAG legibility conform still runs afterwards so muted colors stay readable
 * against the theme background. Lightness-only conform (ensureContrast) —
 * hue and the muted saturation survive it.
 */

import { parseHexRgb } from "./color-distance";
import { hslToRgb, rgbToHex, rgbToHsl } from "./color-utils";
import {
	MAX_CONTRAST_FLOOR,
	MIN_CONTRAST_FLOOR,
	THEME_BACKGROUNDS,
	ensureContrast,
} from "./page-repair";
import { type LinkColorSettings } from "./settings-data";

/**
 * Effective mute strength is capped below 1: near-total chroma compression
 * converges every hue toward gray, defeating the "keep the hue" design (and
 * repair-ladder near-gray logic upstream). 0.65 keeps ~35% saturation.
 */
export const MAX_EFFECTIVE_MUTE = 0.65;

/**
 * Desaturate `hex` by `strength01` (0..1, clamped to ≤ MAX_EFFECTIVE_MUTE),
 * preserving hue and lightness, then re-run the WCAG legibility conform
 * against the theme's note background (same settings-driven rule as the
 * color-computation-time conform in color-core).
 */
export function muteColor(
	hex: string,
	strength01: number,
	isDarkMode: boolean,
	settings: LinkColorSettings,
): string {
	const strength = Math.min(MAX_EFFECTIVE_MUTE, Math.max(0, strength01));
	const hsl = rgbToHsl(...parseHexRgb(hex));
	const muted = hslToRgb(hsl.h, hsl.s * (1 - strength), hsl.l);
	const mutedHex = rgbToHex(muted.r, muted.g, muted.b);
	if (!settings.enforceContrast) return mutedHex;
	const floor = Math.min(
		MAX_CONTRAST_FLOOR,
		Math.max(MIN_CONTRAST_FLOOR, settings.minContrastRatio),
	);
	return ensureContrast(
		mutedHex,
		THEME_BACKGROUNDS[isDarkMode ? "dark" : "light"],
		floor,
	);
}
