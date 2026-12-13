/**
 * Tests for the stable public API exposed to other plugins.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPublicApi, createStubApi, disposeApi, emitRecolorEvent, type LinkColorerApi } from "../src/public-api";
import { DEFAULT_SETTINGS, type LinkColorSettings, PALETTES } from "../src/settings-data";
import { applyAggressiveVariant, buildCacheKey, djb2Hash, hashStrictFull } from "../src/color-utils";
import { contrastRatio } from "../src/color-distance";
import {
	clearPageColors,
	recordPageColors,
} from "../src/page-color-registry";
import {
	ensureContrast,
	MIN_CONTRAST_RATIO,
	repairPageColors,
	THEME_BACKGROUNDS,
} from "../src/page-repair";
import {
	computeColorWithoutCaching,
	computeRandomColorWithoutCaching,
	getColor,
	textColorMap,
	colorUsageMap,
	linkPaletteIndexMap,
	resetDarkModeRevision,
} from "../src/color-core";

const DARK_SETTINGS: LinkColorSettings = {
	...DEFAULT_SETTINGS,
	palette: "vibrant",
	ignorePrefix: true,
	hashMode: "strict-full",
	customSeed: 12345,
};

function makePlugin(
	settings: LinkColorSettings = DARK_SETTINGS,
	activeFilePath: string | null = null,
) {
	const registeredEvents: { off: () => void }[] = [];
	const triggeredEvents: { name: string; payload: unknown }[] = [];
	const handlers = new Map<string, Array<(...args: unknown[]) => void | Promise<void>>>();

	return {
		settings,
		app: {
			workspace: {
				getActiveFile: () => (activeFilePath ? { path: activeFilePath } : null),
				on: (name: string, callback: (...args: unknown[]) => void | Promise<void>) => {
					if (!handlers.has(name)) {
						handlers.set(name, []);
					}
					handlers.get(name)!.push(callback);
					const eventRef = {
						off: () => {
							const list = handlers.get(name) ?? [];
							const idx = list.indexOf(callback);
							if (idx !== -1) list.splice(idx, 1);
						},
					};
					registeredEvents.push(eventRef);
					return eventRef as unknown;
				},
				trigger: (name: string, payload: unknown) => {
					triggeredEvents.push({ name, payload });
					for (const cb of handlers.get(name) ?? []) {
						cb(payload);
					}
				},
				offref: (eventRef: unknown) => {
					(eventRef as { off: () => void }).off();
				},
			},
		},
		registerEvent: (eventRef: unknown) => {
			registeredEvents.push(eventRef as { off: () => void });
		},
		_registeredEvents: registeredEvents,
		_triggeredEvents: triggeredEvents,
		_handlers: handlers,
	};
}

type TestPlugin = ReturnType<typeof makePlugin>;

function setDarkMode(isDark = true) {
	// @ts-expect-error - minimal document stub for unit tests
	global.document = {
		body: {
			classList: {
				contains: (cls: string) => (cls === "theme-dark" ? isDark : false),
			},
		},
	};
}

function clearDocument() {
	// @ts-expect-error
	delete global.document;
}

describe("public API", () => {
	beforeEach(() => {
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetDarkModeRevision();
		setDarkMode(true);
	});

	afterEach(() => {
		clearDocument();
	});

	it("stub API is not ready and returns null", () => {
		const stub = createStubApi();
		expect(stub.version).toBe(1);
		expect(stub.isReady()).toBe(false);
		expect(stub.getColorForLink("anything")).toBeNull();
		expect(stub.getColorsForLinks(["a", "b"])).toEqual({ a: null, b: null });
	});

	it("returns a deterministic hex color for a text", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);
		expect(api.isReady()).toBe(true);

		const color = api.getColorForLink("Char - B");
		expect(color).toMatch(/^#[0-9a-f]{6}$/);

		const second = api.getColorForLink("Char - B");
		expect(second).toBe(color);
	});

	it("returns the cached color on a hit without growing the cache", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		// Seed the cache via the renderer path.
		getColor("Chapter - Alpha", DARK_SETTINGS, true, true);
		const firstSize = textColorMap.size;
		expect(firstSize).toBeGreaterThan(0);

		const apiColor = api.getColorForLink("Chapter - Alpha");
		expect(apiColor).toMatch(/^#[0-9a-f]{6}$/);

		api.getColorForLink("Chapter - Alpha");
		expect(textColorMap.size).toBe(firstSize);
		expect(linkPaletteIndexMap.size).toBe(firstSize);
	});

	it("batch map matches individual calls", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);
		const texts = ["Alice", "Bob", "Char - C"];

		const singles = Object.fromEntries(texts.map((t) => [t, api.getColorForLink(t)]));
		const batch = api.getColorsForLinks(texts);

		expect(batch).toEqual(singles);
	});

	it("returns null for empty or whitespace input", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		expect(api.getColorForLink("")).toBeNull();
		expect(api.getColorForLink("   ")).toBeNull();
		expect(api.getColorForLink("\t\n")).toBeNull();
	});

	it("version is 1", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);
		expect(api.version).toBe(1);
	});

	it("converges with renderer cache key format", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		// Populate the cache via the renderer path (the same key the API looks up).
		getColor("MD - Chapter One", DARK_SETTINGS, true, true);

		// Build the expected key exactly as the renderer does.
		const seed = DARK_SETTINGS.customSeed;
		const rangeKey = `${DARK_SETTINGS.darkSaturationMin}-${DARK_SETTINGS.darkSaturationMax}-${DARK_SETTINGS.darkLightnessMin}-${DARK_SETTINGS.darkLightnessMax}`;
		const expectedKey = buildCacheKey(
			DARK_SETTINGS.palette,
			true,
			0,
			seed,
			rangeKey,
			DARK_SETTINGS.hashMode,
			"chapter one",
		);

		expect(textColorMap.has(expectedKey)).toBe(true);
		expect(linkPaletteIndexMap.has(expectedKey)).toBe(true);

		const apiColor = api.getColorForLink("MD - Chapter One");
		expect(apiColor).toBe(textColorMap.get(expectedKey));
	});

	it("random mode returns the exact cached renderer color on a hit", () => {
		const settings: LinkColorSettings = { ...DARK_SETTINGS, hashMode: "random" };
		const plugin = makePlugin(settings);
		const api = createPublicApi(plugin);

		// Seed the cache via the renderer path (random mode).
		getColor("MD - Random One", settings, true, true);

		// Build the expected key exactly as the random renderer does.
		const seed = settings.customSeed;
		const rangeKey = `${settings.darkSaturationMin}-${settings.darkSaturationMax}-${settings.darkLightnessMin}-${settings.darkLightnessMax}`;
		const expectedKey = buildCacheKey(
			settings.palette,
			true,
			0,
			seed,
			rangeKey,
			"random",
			"random one",
		);

		expect(textColorMap.has(expectedKey)).toBe(true);
		expect(linkPaletteIndexMap.has(expectedKey)).toBe(true);

		const apiColor = api.getColorForLink("MD - Random One");
		expect(apiColor).toBe(textColorMap.get(expectedKey));
	});

	it("cache miss does not mutate caches, usage stats, or collision stats", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		const color = api.getColorForLink("Never Colored Before");
		expect(color).toMatch(/^#[0-9a-f]{6}$/);

		expect(textColorMap.size).toBe(0);
		expect(linkPaletteIndexMap.size).toBe(0);
		expect(colorUsageMap.size).toBe(0);

		// Batch calls must stay side-effect free too.
		api.getColorsForLinks(["Alice", "Bob"]);
		expect(textColorMap.size).toBe(0);
		expect(linkPaletteIndexMap.size).toBe(0);
		expect(colorUsageMap.size).toBe(0);
	});

	it("getColorsForLinks works when destructured from the api object", () => {
		const plugin = makePlugin();
		const { getColorsForLinks } = createPublicApi(plugin);

		const result = getColorsForLinks(["Alice"]);
		expect(result.Alice).toMatch(/^#[0-9a-f]{6}$/);
	});

	it("is not ready and returns null when the plugin has no settings", () => {
		const plugin = makePlugin();
		plugin.settings = null as unknown as LinkColorSettings;
		const api = createPublicApi(plugin);

		expect(api.isReady()).toBe(false);
		expect(api.getColorForLink("Alice")).toBeNull();
		expect(api.getColorsForLinks(["Alice"])).toEqual({ Alice: null });
	});

	it("disposed api stops answering and reports not ready", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);
		expect(api.isReady()).toBe(true);

		disposeApi(api);

		expect(api.isReady()).toBe(false);
		expect(api.getColorForLink("Alice")).toBeNull();
		// Consistent with the pre-onload stub: each requested text maps to null.
		expect(api.getColorsForLinks(["Alice"])).toEqual({ Alice: null });
	});

	it("onRecolor registers a workspace callback via the plugin", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		const cb = vi.fn();
		api.onRecolor(cb);

		expect(plugin._registeredEvents.length).toBeGreaterThan(0);

		plugin.app.workspace.trigger("link-colorer:recolor", { reason: "reroll" });
		expect(cb).toHaveBeenCalledTimes(1);

		plugin.app.workspace.trigger("link-colorer:recolor", { reason: "settings" });
		expect(cb).toHaveBeenCalledTimes(2);
	});

	it("onRecolor returns an unsubscribe function that removes just that callback", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		const cb = vi.fn();
		const unsubscribe = api.onRecolor(cb);
		expect(typeof unsubscribe).toBe("function");

		plugin.app.workspace.trigger("link-colorer:recolor", { reason: "settings" });
		expect(cb).toHaveBeenCalledTimes(1);

		unsubscribe();
		plugin.app.workspace.trigger("link-colorer:recolor", { reason: "reroll" });
		expect(cb).toHaveBeenCalledTimes(1);

		// Idempotent: unsubscribing twice must not throw.
		unsubscribe();
	});

	it("onRecolor handles async callbacks", async () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		let resolved = false;
		api.onRecolor(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			resolved = true;
		});

		plugin.app.workspace.trigger("link-colorer:recolor", { reason: "settings" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(resolved).toBe(true);
	});
});

describe("WCAG conformance before caching", () => {
	// Light band raised so the raw variant output fails 4.5:1 on white, while
	// ensureContrast still reaches the floor without exhausting its shift cap
	// (the pinned red slot #D50000 conforms by ~L45).
	const CONFORM_SETTINGS: LinkColorSettings = {
		...DEFAULT_SETTINGS,
		palette: "vibrant",
		ignorePrefix: false,
		hashMode: "strict-full",
		customSeed: 12345,
		lightLightnessMin: 55,
		lightLightnessMax: 60,
	};
	// Even higher band: green slot conforms by only ~L46-51, still far under
	// 4.5:1 — ensureContrast's shift cap is exhausted there.
	const CAP_SETTINGS: LinkColorSettings = {
		...CONFORM_SETTINGS,
		lightLightnessMin: 60,
		lightLightnessMax: 65,
	};
	// Stock dark band; the pinned yellow slot #FFD740 already clears 4.5:1
	// against the dark note background.
	const DARK_PASS_SETTINGS: LinkColorSettings = {
		...DEFAULT_SETTINGS,
		palette: "vibrant",
		ignorePrefix: false,
		hashMode: "strict-full",
		customSeed: 12345,
	};

	beforeEach(() => {
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetDarkModeRevision();
	});

	afterEach(() => {
		clearDocument();
	});

	/** Pre-seed usage so `slot` is the unique least-used index (deterministic pick). */
	function pinPaletteSlot(settings: LinkColorSettings, isDarkMode: boolean, slot: number): void {
		const paletteSize = PALETTES[settings.palette]![isDarkMode ? "dark" : "light"].length;
		for (let i = 0; i < paletteSize; i++) {
			if (i === slot) continue;
			colorUsageMap.set(
				`${settings.palette}-${settings.hashMode}-${isDarkMode ? "dark" : "light"}-${settings.customSeed}-${i}`,
				1,
			);
		}
	}

	/** Cache-key the renderer/API build for these settings (darkModeRevision 0). */
	function expectedCacheKey(text: string, settings: LinkColorSettings, isDarkMode: boolean): string {
		const cleaned = text.trim().toLowerCase();
		let rangeKey = isDarkMode
			? `${settings.darkSaturationMin}-${settings.darkSaturationMax}-${settings.darkLightnessMin}-${settings.darkLightnessMax}`
			: `${settings.lightSaturationMin}-${settings.lightSaturationMax}-${settings.lightLightnessMin}-${settings.lightLightnessMax}`;
		// Non-default band/adjustment settings get the settings tag the renderer
		// appends BEFORE the hash-mode segment. Mirrors color-core buildRangeKey
		// exactly: only the ACTIVE theme's four band fields participate.
		const d = DEFAULT_SETTINGS;
		const activeBands = isDarkMode
			? [settings.darkSaturationMin, settings.darkSaturationMax, settings.darkLightnessMin, settings.darkLightnessMax]
			: [settings.lightSaturationMin, settings.lightSaturationMax, settings.lightLightnessMin, settings.lightLightnessMax];
		const defaultBands = isDarkMode
			? [d.darkSaturationMin, d.darkSaturationMax, d.darkLightnessMin, d.darkLightnessMax]
			: [d.lightSaturationMin, d.lightSaturationMax, d.lightLightnessMin, d.lightLightnessMax];
		const bandsAreDefault = activeBands.every((value, i) => value === defaultBands[i]);
		const adjustmentsAreDefault =
			settings.enforceContrast === d.enforceContrast &&
			settings.minContrastRatio === d.minContrastRatio &&
			settings.repairHueShiftMax === d.repairHueShiftMax &&
			settings.repairLightnessShiftMax === d.repairLightnessShiftMax &&
			settings.variantHueSpread === d.variantHueSpread &&
			settings.variantHueJitter === d.variantHueJitter;
		if (!(bandsAreDefault && adjustmentsAreDefault)) {
			rangeKey += `-c${settings.enforceContrast ? settings.minContrastRatio : "off"}-hs${settings.repairHueShiftMax}-ls${settings.repairLightnessShiftMax}-vs${settings.variantHueSpread}-vj${settings.variantHueJitter}`;
		}
		return buildCacheKey(
			settings.palette,
			isDarkMode,
			0,
			settings.customSeed,
			rangeKey,
			settings.hashMode,
			cleaned,
		);
	}

	/**
	 * Raw (pre-conformance) variant color for `slot` at the given usage count.
	 * The cached path reads the usage count AFTER selection has incremented
	 * the pinned slot (0 → 1), so cached-path tests pass 1; the uncached
	 * miss path always uses 0.
	 */
	function rawSlotColor(
		text: string,
		settings: LinkColorSettings,
		isDarkMode: boolean,
		slot: number,
		usageCount: number,
	): string {
		const cleaned = text.trim().toLowerCase();
		const colorList = PALETTES[settings.palette]![isDarkMode ? "dark" : "light"];
		const variantSeed = djb2Hash(cleaned + "|v", settings.customSeed);
		return applyAggressiveVariant(colorList[slot]!, variantSeed, usageCount, isDarkMode, settings);
	}

	it("caches the conformed color for a failing light-theme base (regular mode)", () => {
		setDarkMode(false);
		pinPaletteSlot(CONFORM_SETTINGS, false, 0); // vibrant.light[0] #D50000
		const text = "Conform Me";
		const raw = rawSlotColor(text, CONFORM_SETTINGS, false, 0, 1);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);

		const plugin = makePlugin(CONFORM_SETTINGS);
		const api = createPublicApi(plugin);
		const color = getColor(text, CONFORM_SETTINGS, false, true);
		const conformed = ensureContrast(raw, THEME_BACKGROUNDS.light);
		expect(color).toBe(conformed);
		expect(color).not.toBe(raw);
		expect(color).toBe(textColorMap.get(expectedCacheKey(text, CONFORM_SETTINGS, false)));
		expect(color).toBe(api.getColorForLink(text));
	});

	it("caches the conformed color for a failing light-theme base (random mode)", () => {
		setDarkMode(false);
		const settings: LinkColorSettings = { ...CONFORM_SETTINGS, hashMode: "random" };
		pinPaletteSlot(settings, false, 0);
		const text = "Random Conform";
		const raw = rawSlotColor(text, settings, false, 0, 1);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);

		const plugin = makePlugin(settings);
		const api = createPublicApi(plugin);
		const color = getColor(text, settings, false, true);
		const conformed = ensureContrast(raw, THEME_BACKGROUNDS.light);
		expect(color).toBe(conformed);
		expect(color).not.toBe(raw);
		expect(color).toBe(textColorMap.get(expectedCacheKey(text, settings, false)));
		expect(color).toBe(api.getColorForLink(text));
	});

	it("public API predicts the conformed color on a cache miss (regular mode)", () => {
		setDarkMode(false);
		const plugin = makePlugin(CAP_SETTINGS);
		const api = createPublicApi(plugin);
		const text = "Uncached Peer";
		const cleaned = text.toLowerCase();
		// Cache-miss prediction uses the uncached path: hash % paletteSize,
		// usageCount 0 — not the load-balanced selection.
		const slot = Math.abs(hashStrictFull(cleaned, CAP_SETTINGS.customSeed)) % 8;
		const raw = rawSlotColor(text, CAP_SETTINGS, false, slot, 0);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);

		const apiColor = api.getColorForLink(text);
		expect(apiColor).toBe(ensureContrast(raw, THEME_BACKGROUNDS.light));
		expect(apiColor).toBe(getColor(text, CAP_SETTINGS, false, false));
		expect(apiColor).toBe(computeColorWithoutCaching(cleaned, CAP_SETTINGS, false, CAP_SETTINGS.customSeed).color);
		// Zero-write contract preserved.
		expect(textColorMap.size).toBe(0);
		expect(linkPaletteIndexMap.size).toBe(0);
		expect(colorUsageMap.size).toBe(0);
	});

	it("public API predicts the conformed color on a cache miss (random mode)", () => {
		setDarkMode(false);
		const settings: LinkColorSettings = { ...CAP_SETTINGS, hashMode: "random" };
		const plugin = makePlugin(settings);
		const api = createPublicApi(plugin);
		const text = "Uncached Random";
		const cleaned = text.toLowerCase();
		const slot = Math.abs(djb2Hash(cleaned, settings.customSeed)) % 8;
		const raw = rawSlotColor(text, settings, false, slot, 0);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);

		const apiColor = api.getColorForLink(text);
		expect(apiColor).toBe(ensureContrast(raw, THEME_BACKGROUNDS.light));
		expect(apiColor).toBe(getColor(text, settings, false, false));
		expect(apiColor).toBe(computeRandomColorWithoutCaching(cleaned, settings, false, settings.customSeed).color);
		expect(textColorMap.size).toBe(0);
		expect(linkPaletteIndexMap.size).toBe(0);
		expect(colorUsageMap.size).toBe(0);
	});

	it("dark-theme colors that already clear 4.5:1 are returned unchanged", () => {
		setDarkMode(true);
		pinPaletteSlot(DARK_PASS_SETTINGS, true, 2); // vibrant.dark[2] #FFD740
		const text = "Bright Dark";
		const raw = rawSlotColor(text, DARK_PASS_SETTINGS, true, 2, 1);
		// Non-vacuous precondition: this slot's raw variant passes on its own.
		expect(contrastRatio(raw, THEME_BACKGROUNDS.dark)).toBeGreaterThanOrEqual(MIN_CONTRAST_RATIO);

		const plugin = makePlugin(DARK_PASS_SETTINGS);
		const api = createPublicApi(plugin);
		expect(getColor(text, DARK_PASS_SETTINGS, true, true)).toBe(raw);
		expect(api.getColorForLink(text)).toBe(raw);
	});

	it("repair walk starts from the conformed base without re-conforming it", () => {
		setDarkMode(false);
		pinPaletteSlot(CONFORM_SETTINGS, false, 0);
		const text = "Repair Walk";
		const raw = rawSlotColor(text, CONFORM_SETTINGS, false, 0, 1);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);

		const plugin = makePlugin(CONFORM_SETTINGS);
		const api = createPublicApi(plugin);
		const conformed = getColor(text, CONFORM_SETTINGS, false);
		// Cap not exhausted here: ensureContrast is idempotent on this color.
		expect(ensureContrast(conformed, THEME_BACKGROUNDS.light)).toBe(conformed);

		const finalColors = repairPageColors([text], (t) => getColor(t, CONFORM_SETTINGS, false), {
			enabled: true,
			threshold: 12,
		});
		expect(finalColors.get(text)).toBe(conformed);
		expect(finalColors.get(text)).toBe(textColorMap.get(expectedCacheKey(text, CONFORM_SETTINGS, false)));
		expect(finalColors.get(text)).toBe(api.getColorForLink(text));
	});

	it("cap-exhausted conform is not double-darkened by the repair walk", () => {
		setDarkMode(false);
		pinPaletteSlot(CAP_SETTINGS, false, 7); // vibrant.light[7] #00C853
		const text = "Cap Case";
		const raw = rawSlotColor(text, CAP_SETTINGS, false, 7, 1);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);

		const plugin = makePlugin(CAP_SETTINGS);
		const api = createPublicApi(plugin);
		const conformed = getColor(text, CAP_SETTINGS, false);
		// Cap exhausted: even the conformed color stays under the floor, so a
		// second ensureContrast would darken it further (not idempotent).
		expect(contrastRatio(conformed, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);
		expect(ensureContrast(conformed, THEME_BACKGROUNDS.light)).not.toBe(conformed);

		const finalColors = repairPageColors([text], (t) => getColor(t, CAP_SETTINGS, false), {
			enabled: true,
			threshold: 12,
		});
		expect(finalColors.get(text)).toBe(conformed);
		expect(finalColors.get(text)).toBe(textColorMap.get(expectedCacheKey(text, CAP_SETTINGS, false)));
		expect(finalColors.get(text)).toBe(api.getColorForLink(text));
	});

	it("recordStats write-back pins the singly-conformed hex into both maps (regular mode)", () => {
		setDarkMode(false);
		const plugin = makePlugin(CAP_SETTINGS);
		const api = createPublicApi(plugin);
		const text = "Record A";
		const cleaned = text.toLowerCase();
		// The recordStats path is uncached: plain-hash slot selection, usage 0.
		const slot = Math.abs(hashStrictFull(cleaned, CAP_SETTINGS.customSeed)) % 8;
		const raw = rawSlotColor(text, CAP_SETTINGS, false, slot, 0);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);

		// The completed-link recording call Live Preview makes (shouldCache
		// false, recordStats true — the write-back path in color-core).
		const color = getColor(text, CAP_SETTINGS, false, false, true);
		const conformed = ensureContrast(raw, THEME_BACKGROUNDS.light);
		// The returned color is the singly-conformed hex...
		expect(color).toBe(conformed);
		// ...and the recording contract wrote it into BOTH maps...
		const key = expectedCacheKey(text, CAP_SETTINGS, false);
		expect(textColorMap.get(key)).toBe(conformed);
		expect(linkPaletteIndexMap.get(key)).toBe(slot);
		// ...the cap-exhausted regime holds: a second ensureContrast would
		// shift the recorded color again (this is what the main.ts call sites
		// must NOT redo — see test/conform-integration.test.ts)...
		expect(ensureContrast(conformed, THEME_BACKGROUNDS.light)).not.toBe(conformed);
		// ...and the public API reads back exactly the recorded color.
		expect(api.getColorForLink(text)).toBe(conformed);
	});

	it("recordStats write-back pins the singly-conformed hex into both maps (random mode)", () => {
		setDarkMode(false);
		const settings: LinkColorSettings = { ...CAP_SETTINGS, hashMode: "random" };
		const plugin = makePlugin(settings);
		const api = createPublicApi(plugin);
		const text = "Random Write";
		const cleaned = text.toLowerCase();
		// Random mode records the plain djb2 hash slot at usage 0.
		const slot = Math.abs(djb2Hash(cleaned, settings.customSeed)) % 8;
		const raw = rawSlotColor(text, settings, false, slot, 0);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);

		const color = getColor(text, settings, false, false, true);
		const conformed = ensureContrast(raw, THEME_BACKGROUNDS.light);
		expect(color).toBe(conformed);
		const key = expectedCacheKey(text, settings, false);
		expect(textColorMap.get(key)).toBe(conformed);
		expect(linkPaletteIndexMap.get(key)).toBe(slot);
		expect(ensureContrast(conformed, THEME_BACKGROUNDS.light)).not.toBe(conformed);
		expect(api.getColorForLink(text)).toBe(conformed);
	});
});

describe("emitRecolorEvent", () => {
	it("fires link-colorer:recolor with the given reason", () => {
		const plugin = makePlugin();

		emitRecolorEvent(plugin, 'settings');
		expect(plugin._triggeredEvents).toContainEqual({
			name: "link-colorer:recolor",
			payload: { reason: "settings" },
		});

		emitRecolorEvent(plugin, 'reroll');
		expect(plugin._triggeredEvents).toContainEqual({
			name: "link-colorer:recolor",
			payload: { reason: "reroll" },
		});

		emitRecolorEvent(plugin, 'auto-reroll');
		expect(plugin._triggeredEvents).toContainEqual({
			name: "link-colorer:recolor",
			payload: { reason: "auto-reroll" },
		});
	});
});

describe("display colors (page-color registry)", () => {
	beforeEach(() => {
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetDarkModeRevision();
		clearPageColors();
		setDarkMode(true);
	});

	afterEach(() => {
		clearPageColors();
		clearDocument();
	});

	it("returns the exact painted colors from the registry for a specified page", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);
		recordPageColors(
			"Notes/Page.md",
			new Map([
				["Char - Alice", "#ff0000"],
				["Loc - Alice", "#00ff00"],
			]),
			DARK_SETTINGS,
		);

		// Exact targets hit even though both clean to the same prefix-stripped
		// key ("alice") — the exact probe runs before the cleaned probe.
		expect(api.getDisplayColorForLink!("Char - Alice", { sourcePath: "Notes/Page.md" })).toBe("#ff0000");
		expect(api.getDisplayColorForLink!("Loc - Alice", { sourcePath: "Notes/Page.md" })).toBe("#00ff00");
	});

	it("resolves sourcePath: undefined to the active file", () => {
		const plugin = makePlugin(DARK_SETTINGS, "Notes/Active.md");
		const api = createPublicApi(plugin);
		recordPageColors("Notes/Active.md", new Map([["Note A", "#aabbcc"]]), DARK_SETTINGS);
		expect(api.getDisplayColorForLink!("Note A")).toBe("#aabbcc");

		// A text the active page's snapshot does not hold falls through to the
		// cached/deterministic path (no registry hit for it).
		expect(api.getDisplayColorForLink!("Unrelated Note")).not.toBe("#aabbcc");
	});

	it("probe order: basename lookup for path-form text", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);
		// The registry recorded the basename target as painted.
		recordPageColors("Page.md", new Map([["Char - X", "#123456"]]), DARK_SETTINGS);
		expect(
			api.getDisplayColorForLink!("World Building/Char - X", { sourcePath: "Page.md" }),
		).toBe("#123456");
	});

	it("falls back to the cached base color when the registry has no snapshot", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);
		getColor("MD - Chapter One", DARK_SETTINGS, true);

		// sourcePath: null skips the registry entirely → cached base color.
		expect(api.getDisplayColorForLink!("MD - Chapter One", { sourcePath: null })).toBe(
			api.getColorForLink("MD - Chapter One"),
		);
	});

	it("cached-path basename fallback: multi-segment path resolves the basename's cached color", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);
		const pinned = getColor("Simple Note", DARK_SETTINGS, true);

		// "Docs/Places/Simple Note" cleans (stripPrefix "/") to
		// "places/simple note" — a cache MISS — while the basename
		// "Simple Note" is pinned. The fallback must find it.
		expect(api.getDisplayColorForLink!("Docs/Places/Simple Note", { sourcePath: null })).toBe(pinned);
	});

	it("cachedOnly returns null on a total miss and the repaired color on a registry hit", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		expect(api.getDisplayColorForLink!("Never Painted", { cachedOnly: true, sourcePath: null })).toBeNull();

		recordPageColors("Page.md", new Map([["Colliding Note", "#654321"]]), DARK_SETTINGS);
		// Registry hit precedes the cachedOnly gate.
		expect(api.getDisplayColorForLink!("Colliding Note", { cachedOnly: true, sourcePath: "Page.md" })).toBe("#654321");
	});

	it("pure read: a full-miss display lookup never mutates caches or usage stats", () => {
		const plugin = makePlugin();
		const api = createPublicApi(plugin);

		const color = api.getDisplayColorForLink!("Brand New Note", { sourcePath: null });
		expect(color).toMatch(/^#[0-9a-f]{6}$/i);
		expect(textColorMap.size).toBe(0);
		expect(linkPaletteIndexMap.size).toBe(0);
		expect(colorUsageMap.size).toBe(0);
	});

	it("getPageColors returns the recorded exact map (active-file default, copies)", () => {
		const plugin = makePlugin(DARK_SETTINGS, "Notes/Active.md");
		const api = createPublicApi(plugin);
		recordPageColors("Notes/Active.md", new Map([["Note A", "#111111"]]), DARK_SETTINGS);

		const map = api.getPageColors!();
		expect(map.get("note a")).toBe("#111111");
		// Copy: mutating the result must not corrupt the snapshot.
		(map as Map<string, string>).set("note a", "#corrupted");
		expect(api.getPageColors!().get("note a")).toBe("#111111");

		expect(api.getPageColors!("Unknown.md").size).toBe(0);
		expect(api.getPageColors!(null).size).toBe(0);
	});

	it("stub API returns the null-object display results", () => {
		const stub = createStubApi();
		expect(stub.getDisplayColorForLink!("anything")).toBeNull();
		expect(stub.getDisplayColorForLink!("anything", { cachedOnly: true })).toBeNull();
		expect(stub.getPageColors!().size).toBe(0);
		expect(stub.getColorRevision!()).toBe(0);
	});

	it("disposed API returns null / empty map", () => {
		const plugin = makePlugin(DARK_SETTINGS, "Notes/Active.md");
		const api = createPublicApi(plugin);
		recordPageColors("Notes/Active.md", new Map([["Note A", "#111111"]]), DARK_SETTINGS);
		disposeApi(api);

		expect(api.getDisplayColorForLink!("Note A")).toBeNull();
		expect(api.getPageColors!().size).toBe(0);
	});

	it("disposed API getColorRevision returns 0", () => {
		// Discriminating mock: a missing disposed-guard would leak 1234 here
		// (the shared makePlugin has no getColorRevision — extend only this
		// instance so other tests keep its shape).
		const plugin = { ...makePlugin(), getColorRevision: () => 1234 };
		const api = createPublicApi(plugin);
		disposeApi(api);
		expect(api.getColorRevision!()).toBe(0);
	});

	it("getColorRevision survives a throwing plugin revision getter", () => {
		const plugin = {
			...makePlugin(),
			getColorRevision: () => {
				throw new Error("boom");
			},
		} as ReturnType<typeof makePlugin>;
		const api = createPublicApi(plugin);
		expect(api.getColorRevision!()).toBe(0); // try/catch parity
	});

	it("API version stays 1 with the display additions", () => {
		expect(createPublicApi(makePlugin()).version).toBe(1);
		expect(createStubApi().version).toBe(1);
	});
});
