/**
 * Pure settings data (no Obsidian imports).
 *
 * Kept separate from the settings UI so that color-computation modules
 * and the public API can be unit-tested without pulling in the Obsidian
 * runtime or the plugin lifecycle.
 */

// --- 1. DEFINED PALETTES ---
// The palette data lives in palettes.ts (pure data module); re-exported here
// so every existing `./settings-data` import keeps working unchanged.
import type { PaletteType } from "./palettes";
export { PALETTES, type PaletteType } from "./palettes";

// Updated to include all hash modes
export type HashMode =
	| "random"
	| "strict-full"
	| "strict-acronym"
	| "phonetic-ipa";

import { type IndicatorGlyphStyleId } from "./indicators";
// The glyph-style ids are declared next to their presets in the Obsidian-free
// indicators core; re-exported here for settings consumers (canonical import
// remains `./indicators`).
export type { IndicatorGlyphStyleId };

export interface LinkColorSettings {
	palette: PaletteType;
	ignorePrefix: boolean;
	hashMode: HashMode;
	customSeed: number; // New setting for the hash seed
	rerollOnFileChange: boolean; // Automatically re-roll colors when switching files
	priorityFilePrefix: string; // Process files matching this prefix first on re-roll
	// Auto-reroll when too many links share same color
	autoRerollThreshold: number; // Percentage threshold (0-100) - when % of links share colors, auto-reroll
	// --- Color variant settings ---
	darkSaturationMin: number;
	darkSaturationMax: number;
	darkLightnessMin: number;
	darkLightnessMax: number;
	lightSaturationMin: number;
	lightSaturationMax: number;
	lightLightnessMin: number;
	lightLightnessMax: number;
	// --- Per-page collision repair ---
	// When two different link targets on one page get colors too close to
	// tell apart (CIEDE2000 ΔE00 under repairDeltaEThreshold), the later
	// link is shifted to a nearby variant of its base color for that page.
	pageCollisionRepair: boolean;
	repairDeltaEThreshold: number;
	// --- Page-side paint adjustments ---
	// WCAG contrast conform of computed base colors against the theme's note
	// background. Off = links keep their raw palette/variant color untouched.
	enforceContrast: boolean;
	// Contrast ratio the conform targets (clamped to 1.5..7.0 at the use
	// site). 4.5 = WCAG AA for normal text.
	minContrastRatio: number;
	// Max hue rotation (degrees) of per-page collision-repair variants
	// (clamped to 0..45). 0 = lightness-only repair: pure palette hue kept.
	repairHueShiftMax: number;
	// Max lightness shift (L* units) of repair variants (clamped to 0..15).
	repairLightnessShiftMax: number;
	// Usage hue fan spread (degrees) per load-balancing usage step
	// (clamped to 0..30). 0 = no usage-based hue fan.
	variantHueSpread: number;
	// Per-link random hue variation amplitude (degrees, ±) (clamped to 0..20).
	variantHueJitter: number;
	// --- Gender indicators ---
	// Small glyphs before links whose resolved target matches a configured
	// filename prefix and carries a gender field (frontmatter first, then the
	// Dataview inline `gender:: Female` syntax in the note body).
	indicatorsEnabled: boolean;
	indicatorGlyphStyle: IndicatorGlyphStyleId;
	indicatorFemaleGlyph: string;
	indicatorMaleGlyph: string;
	indicatorPrefixes: string;
	indicatorKey: string;
	// --- Missing notes (unresolved links) ---
	// How unresolved ("not created yet") links are separated from created
	// ones: 'native' keeps Obsidian's own styling, 'muted' desaturates the
	// plugin color (hue kept), 'marked' adds a dotted underline, and
	// 'muted+marked' combines both.
	unresolvedStyle: "native" | "muted" | "marked" | "muted+marked";
	// Mute strength percentage (0-100): how much saturation is removed from
	// unresolved links' colors. 60 keeps 40% saturation.
	unresolvedMuteStrength: number;
}

export const DEFAULT_SETTINGS: LinkColorSettings = {
	palette: "vibrant",
	ignorePrefix: true,
	hashMode: "strict-full",
	customSeed: 5381, // Default DJB2 seed
	rerollOnFileChange: false,
	priorityFilePrefix: "",
	autoRerollThreshold: 30, // Auto-reroll when 30%+ links share colors
	// Color variant settings
	darkSaturationMin: 70,
	darkSaturationMax: 90,
	darkLightnessMin: 60,
	darkLightnessMax: 75,
	lightSaturationMin: 70,
	lightSaturationMax: 90,
	lightLightnessMin: 35,
	lightLightnessMax: 45,
	// Per-page collision repair
	pageCollisionRepair: true,
	repairDeltaEThreshold: 12,
	// Page-side paint adjustments (defaults reproduce the pre-settings behavior)
	enforceContrast: true,
	minContrastRatio: 4.5,
	repairHueShiftMax: 28,
	repairLightnessShiftMax: 5,
	variantHueSpread: 15,
	variantHueJitter: 10,
	// Gender indicators
	indicatorsEnabled: true,
	indicatorGlyphStyle: "glyphs",
	indicatorFemaleGlyph: "❀",
	indicatorMaleGlyph: "⚔",
	indicatorPrefixes: "Char - ",
	indicatorKey: "gender",
	// Missing notes (unresolved links)
	unresolvedStyle: "muted",
	unresolvedMuteStrength: 60,
};
