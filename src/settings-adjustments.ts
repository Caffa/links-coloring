/**
 * Settings UI: "Page adjustments & visibility" section.
 *
 * Split out of settings.ts (same render pattern): every control here affects
 * how colors are computed/painted, so all changes flow through the
 * `onColorSettingChange` callback, which the settings tab wires to
 * `plugin.applyColorSettingsChange()` (persist → cache reset → repaint →
 * peer-facing recolor event, debounced).
 */
import { Setting } from "obsidian";
import type LinkColorPlugin from "./main";
import { DEFAULT_SETTINGS } from "./settings-data";
import { MAX_REPAIR_THRESHOLD, MIN_REPAIR_THRESHOLD } from "./page-repair";

/** Field names this section renders; "Reset adjustments" restores them all. */
const ADJUSTMENT_FIELDS = [
	"pageCollisionRepair",
	"repairDeltaEThreshold",
	"enforceContrast",
	"minContrastRatio",
	"repairHueShiftMax",
	"repairLightnessShiftMax",
	"variantHueSpread",
	"variantHueJitter",
	"darkSaturationMin",
	"darkSaturationMax",
	"darkLightnessMin",
	"darkLightnessMax",
	"lightSaturationMin",
	"lightSaturationMax",
	"lightLightnessMin",
	"lightLightnessMax",
] as const;

export function renderColorAdjustmentSettings(
	containerEl: HTMLElement,
	plugin: LinkColorPlugin,
	onColorSettingChange: () => void,
	rerender: () => void,
): void {
	new Setting(containerEl).setName("Page adjustments & visibility").setHeading();

	new Setting(containerEl)
		.setName("Repair collisions between links on the same page")
		.setDesc(
			"If two different links on one page get colors too close to tell apart, the later link shifts to a nearby shade so both stay distinct.",
		)
		.addToggle((toggle) =>
			toggle
				.setValue(plugin.settings.pageCollisionRepair)
				.onChange(async (value) => {
					plugin.settings.pageCollisionRepair = value;
					onColorSettingChange();
					rerender();
				}),
		);

	if (plugin.settings.pageCollisionRepair) {
		new Setting(containerEl)
			.setName("Collision distinctness floor (ΔE00)")
			.setDesc(
				"How different two link colors on one page must look (CIEDE2000). Higher is easier to tell apart but shifts more colors.",
			)
			.addSlider((slider) =>
				slider
					.setLimits(MIN_REPAIR_THRESHOLD, MAX_REPAIR_THRESHOLD, 1)
					.setValue(plugin.settings.repairDeltaEThreshold)
					.setDynamicTooltip()
					.onChange(async (value) => {
						plugin.settings.repairDeltaEThreshold = value;
						onColorSettingChange();
					}),
			);

		new Setting(containerEl)
			.setName("Repair hue shift limit")
			.setDesc(
				"How far a repair variant may rotate the base hue. 0° = lightness-only repair: pure palette hue preserved.",
			)
			.addSlider((slider) =>
				slider
					.setLimits(0, 45, 2)
					.setValue(plugin.settings.repairHueShiftMax)
					.setDynamicTooltip()
					.onChange(async (value) => {
						plugin.settings.repairHueShiftMax = value;
						onColorSettingChange();
					}),
			);

		new Setting(containerEl)
			.setName("Repair lightness shift limit")
			.setDesc(
				"How far a repair variant may lighten or darken the base color (lightness units).",
			)
			.addSlider((slider) =>
				slider
					.setLimits(0, 15, 1)
					.setValue(plugin.settings.repairLightnessShiftMax)
					.setDynamicTooltip()
					.onChange(async (value) => {
						plugin.settings.repairLightnessShiftMax = value;
						onColorSettingChange();
					}),
			);
	}

	new Setting(containerEl)
		.setName("Enforce contrast against the background")
		.setDesc(
			"Lighten or darken link colors that would be hard to read against the note background.",
		)
		.addToggle((toggle) =>
			toggle
				.setValue(plugin.settings.enforceContrast)
				.onChange(async (value) => {
					plugin.settings.enforceContrast = value;
					onColorSettingChange();
					rerender();
				}),
		);

	if (plugin.settings.enforceContrast) {
		new Setting(containerEl)
			.setName("Minimum contrast ratio")
			.setDesc("4.5 = WCAG AA for normal text.")
			.addSlider((slider) =>
				slider
					.setLimits(1.5, 7.0, 0.5)
					.setValue(plugin.settings.minContrastRatio)
					.setDynamicTooltip()
					.onChange(async (value) => {
						plugin.settings.minContrastRatio = value;
						onColorSettingChange();
					}),
			);
	}

	new Setting(containerEl)
		.setName("Usage hue fan")
		.setDesc(
			"How far each extra link sharing a palette color rotates away from it. 0° keeps every usage at the exact palette hue.",
		)
		.addSlider((slider) =>
			slider
				.setLimits(0, 30, 5)
				.setValue(plugin.settings.variantHueSpread)
				.setDynamicTooltip()
				.onChange(async (value) => {
					plugin.settings.variantHueSpread = value;
					onColorSettingChange();
				}),
		);

	new Setting(containerEl)
		.setName("Per-link hue variation")
		.setDesc("Random hue wiggle (±) applied per link so identical fans look less mechanical.")
		.addSlider((slider) =>
			slider
				.setLimits(0, 20, 2)
				.setValue(plugin.settings.variantHueJitter)
				.setDynamicTooltip()
				.onChange(async (value) => {
					plugin.settings.variantHueJitter = value;
					onColorSettingChange();
				}),
		);

	// --- Theme saturation & lightness bands (collapsible) ---
	const details = containerEl.createEl("details");
	details.createEl("summary", { text: "Theme saturation & lightness bands" });

	// Slider 0..100; min fields are clamped so they never exceed their max
	// partner (and vice versa).
	const bandSlider = (
		name: string,
		getValue: () => number,
		apply: (value: number) => void,
	): void => {
		new Setting(details)
			.setName(name)
			.addSlider((slider) =>
				slider
					.setLimits(0, 100, 1)
					.setValue(getValue())
					.setDynamicTooltip()
					.onChange(async (value) => {
						apply(value);
						onColorSettingChange();
					}),
			);
	};
	const s = plugin.settings;
	bandSlider(
		"Dark theme saturation min",
		() => s.darkSaturationMin,
		(v) => (s.darkSaturationMin = Math.min(v, s.darkSaturationMax)),
	);
	bandSlider(
		"Dark theme saturation max",
		() => s.darkSaturationMax,
		(v) => (s.darkSaturationMax = Math.max(v, s.darkSaturationMin)),
	);
	bandSlider(
		"Dark theme lightness min",
		() => s.darkLightnessMin,
		(v) => (s.darkLightnessMin = Math.min(v, s.darkLightnessMax)),
	);
	bandSlider(
		"Dark theme lightness max",
		() => s.darkLightnessMax,
		(v) => (s.darkLightnessMax = Math.max(v, s.darkLightnessMin)),
	);
	bandSlider(
		"Light theme saturation min",
		() => s.lightSaturationMin,
		(v) => (s.lightSaturationMin = Math.min(v, s.lightSaturationMax)),
	);
	bandSlider(
		"Light theme saturation max",
		() => s.lightSaturationMax,
		(v) => (s.lightSaturationMax = Math.max(v, s.lightSaturationMin)),
	);
	bandSlider(
		"Light theme lightness min",
		() => s.lightLightnessMin,
		(v) => (s.lightLightnessMin = Math.min(v, s.lightLightnessMax)),
	);
	bandSlider(
		"Light theme lightness max",
		() => s.lightLightnessMax,
		(v) => (s.lightLightnessMax = Math.max(v, s.lightLightnessMin)),
	);

	new Setting(containerEl)
		.setName("Reset adjustments")
		.setDesc("Restore every adjustment and band value in this section to its default.")
		.addButton((btn) =>
			btn.setButtonText("Reset adjustments to defaults").onClick(() => {
				const defaults = DEFAULT_SETTINGS as unknown as Record<
					(typeof ADJUSTMENT_FIELDS)[number],
					number | boolean
				>;
				for (const field of ADJUSTMENT_FIELDS) {
					const value = defaults[field];
					if (value === undefined) continue;
					(plugin.settings as unknown as Record<string, number | boolean>)[field] =
						value;
				}
				onColorSettingChange();
				rerender();
			}),
		);
}
