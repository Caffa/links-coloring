/**
 * Tests for the plugin-level color primitive API (Phase 1 of the
 * link-colorer ↔ various-complements color-match plan).
 *
 * Unlike the pure-function tests in public-api.test.ts, these construct the
 * real LinkColorPlugin (the obsidian runtime aliased to test/obsidian-mock.ts)
 * so the revision-counter trigger wiring — css-change handler, reroll
 * command, resetColorState — is exercised through the actual handlers, using
 * the same handler-capture mock style as public-api.test.ts.
 */
import { readFileSync } from "node:fs";
import type { EditorState } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Aliased to test/obsidian-mock.ts by vitest.config.ts — the same class the
// src instanceof checks see.
import { MarkdownView } from "obsidian";
import LinkColorPlugin, { createLinkColorViewClass } from "../src/main";
import { LINK_COLORER_API_VERSION, buildTargetColorMap } from "../src/public-api";
import { getCurrentConfig } from "../src/performance-config";
import {
	colorUsageMap,
	computeColorWithoutCaching,
	getColor,
	linkPaletteIndexMap,
	resetDarkModeRevision,
	textColorMap,
} from "../src/color-core";
import { deltaE2000, srgbHexToCielab, contrastRatio } from "../src/color-distance";
import {
	buildVariantLadder,
	repairPageColors,
	THEME_BACKGROUNDS,
} from "../src/page-repair";
import { clearPageColors, recordPageColors } from "../src/page-color-registry";
import { bumpIndicatorRevision } from "../src/indicators";
import { stripPrefix } from "../src/color-utils";

const MANIFEST = JSON.parse(
	readFileSync(new URL("../manifest.json", import.meta.url), "utf8"),
) as { id: string; version: string };

type Handler = (...args: unknown[]) => void | Promise<void>;

/** App mock with the same handler-capture mechanics as public-api.test.ts. */
function makeApp() {
	const handlers = new Map<string, Handler[]>();
	return {
		isMobile: false,
		vault: {
			getMarkdownFiles: () => [] as unknown[],
			// Real cachedRead signature; tests that exercise the precompute
			// path override this to return file content.
			cachedRead: () => Promise.resolve("") as Promise<string>,
		},
		// Minimal metadata index: the indicator adapter only needs lookups to
		// miss and an event channel it never fires in these tests.
		metadataCache: {
			getFileCache: () => null,
			getFirstLinkpathDest: () => null,
			on: (name: string, callback: Handler) => {
				if (!handlers.has(name)) handlers.set(name, []);
				handlers.get(name)!.push(callback);
				return { off: () => {} };
			},
		},
		workspace: {
			getActiveFile: () => null,
			updateOptions: () => {},
			iterateRootLeaves: (_cb: unknown) => {},
			// Real Workspace API also has this; forceViewUpdate uses it to
			// reach popout-window views (no-op: no leaves in the mock).
			iterateAllLeaves: (_cb: unknown) => {},
			on: (name: string, callback: Handler) => {
				if (!handlers.has(name)) handlers.set(name, []);
				handlers.get(name)!.push(callback);
				return {
					off: () => {
						const list = handlers.get(name) ?? [];
						const idx = list.indexOf(callback);
						if (idx !== -1) list.splice(idx, 1);
					},
				};
			},
			offref: (eventRef: { off: () => void }) => eventRef.off(),
			trigger: (name: string, ...args: unknown[]) => {
				for (const cb of handlers.get(name) ?? []) cb(...args);
			},
		},
		_handlers: handlers,
	};
}

type TestApp = ReturnType<typeof makeApp>;

interface CapturedCommand {
	id: string;
	callback?: () => unknown;
}

/**
 * Construct a real plugin instance and run onload against the mock app.
 * `settings` overrides what loadData returns (merged over DEFAULT_SETTINGS
 * by loadSettings), mirroring how settings.ts customizes behavior.
 */
async function makeLoadedPlugin(settings?: Record<string, unknown>) {
	const app = makeApp();
	const plugin = new LinkColorPlugin(app as unknown as object, MANIFEST);
	const commands: CapturedCommand[] = [];
	(plugin as unknown as { addCommand: (cmd: CapturedCommand) => void }).addCommand = (
		cmd: CapturedCommand,
	) => commands.push(cmd);
	if (settings) {
		(plugin as unknown as { loadData: () => Promise<unknown> }).loadData = () =>
			Promise.resolve(settings);
	}
	await plugin.onload();
	return { plugin, app, commands };
}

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

/**
 * EditorView stub with the minimal state buildDecorations needs for its
 * repair cache (doc length + text for the target scan) and the state read
 * by IndicatorAdapter.sourcePathFromView (a field() stub); visibleRanges
 * stay empty so no syntax tree is required.
 */
function makeFakeView(docText = ""): EditorView {
	return {
		visibleRanges: [],
		state: {
			doc: { length: docText.length, toString: () => docText },
			field: () => undefined,
		},
	} as unknown as EditorView;
}

describe("plugin color primitive API", () => {
	beforeEach(() => {
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetDarkModeRevision();
		clearPageColors();
		setDarkMode(true);
		vi.stubGlobal("window", {
			setTimeout: setTimeout.bind(globalThis),
			clearTimeout: clearTimeout.bind(globalThis),
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		clearDocument();
	});

	it("getColorForLinkText returns the exact rendering-path color for sampled link texts", async () => {
		const { plugin } = await makeLoadedPlugin();

		const texts = ["Alice", "Bob", "MD - Chapter One", "Char - B", "Some Note Name"];
		for (const text of texts) {
			// Rendering/precompute path: getColor with its default shouldCache=true.
			const rendered = getColor(text, plugin.settings, true);
			expect(plugin.getColorForLinkText(text)).toBe(rendered);
		}
	});

	it("getColorForLinkText matches the rendering path in random mode too", async () => {
		const { plugin } = await makeLoadedPlugin({ hashMode: "random" });

		for (const text of ["Alice", "MD - Random One"]) {
			const rendered = getColor(text, plugin.settings, true);
			expect(plugin.getColorForLinkText(text)).toBe(rendered);
		}
	});

	it("getColorForLinkText keeps the zero-write contract on a cache miss", async () => {
		const { plugin } = await makeLoadedPlugin();

		const color = plugin.getColorForLinkText("Never Colored Before");
		expect(color).toMatch(/^#[0-9a-f]{6}$/i);

		// The pinned public-API contract: API calls never populate caches,
		// usage stats, or collision stats.
		expect(textColorMap.size).toBe(0);
		expect(linkPaletteIndexMap.size).toBe(0);
		expect(colorUsageMap.size).toBe(0);
	});

	it("getColorForLinkText returns undefined for empty/whitespace input", async () => {
		const { plugin } = await makeLoadedPlugin();

		expect(plugin.getColorForLinkText("")).toBeUndefined();
		expect(plugin.getColorForLinkText("   ")).toBeUndefined();
	});

	it("getColorForLinkText returns undefined before the plugin has loaded", () => {
		const plugin = new LinkColorPlugin(makeApp() as unknown as object, MANIFEST);

		expect(plugin.getColorForLinkText("Alice")).toBeUndefined();
	});

	it("getVersion reports the API contract revision and the manifest version", async () => {
		const { plugin } = await makeLoadedPlugin();

		const version = plugin.getVersion();
		expect(version).toEqual({ api: LINK_COLORER_API_VERSION, plugin: MANIFEST.version });
		expect(version.api).toBeTypeOf("number");
		expect(version.plugin).toBeTypeOf("string");
	});

	it("getVersion works before the plugin has loaded", () => {
		const plugin = new LinkColorPlugin(makeApp() as unknown as object, MANIFEST);

		expect(plugin.getVersion()).toEqual({
			api: LINK_COLORER_API_VERSION,
			plugin: MANIFEST.version,
		});
	});

	it("getTargetColorMap maps cleaned link text to the rendered color", async () => {
		const { plugin } = await makeLoadedPlugin();

		const aliceRendered = getColor("Alice", plugin.settings, true);
		const chapterRendered = getColor("MD - Chapter One", plugin.settings, true);

		const map = plugin.getTargetColorMap();
		// DEFAULT_SETTINGS.ignorePrefix is true, so the cleaned key strips the
		// prefix and lowercases — mirror the cache-key text exactly.
		const chapterKey = stripPrefix("MD - Chapter One")!.trim().toLowerCase();
		expect(map.get(chapterKey)).toBe(chapterRendered);
		expect(map.get("alice")).toBe(aliceRendered);
	});

	it("getTargetColorMap is a stable read-only copy", async () => {
		const { plugin } = await makeLoadedPlugin();

		getColor("Alice", plugin.settings, true);
		const first = plugin.getTargetColorMap();
		expect(first.size).toBeGreaterThan(0);

		// Pure read: repeated calls don't grow the cache and don't share state.
		const second = plugin.getTargetColorMap();
		expect(second.size).toBe(first.size);
		expect(second.get("alice")).toBe(first.get("alice"));

		first.set("mutated", "#000000");
		expect(plugin.getTargetColorMap().has("mutated")).toBe(false);
	});

	it("getColorRevision starts at zero", async () => {
		const { plugin } = await makeLoadedPlugin();

		expect(plugin.getColorRevision()).toBe(0);
	});

	it("getColorRevision bumps on theme change (css-change handler)", async () => {
		const { plugin, app } = await makeLoadedPlugin();

		app.workspace.trigger("css-change");

		expect(plugin.getColorRevision()).toBe(1);
	});

	it("getColorRevision bumps exactly once per reroll command", async () => {
		const { plugin, commands } = await makeLoadedPlugin();

		const cmd = commands.find((c) => c.id === "reroll-colors");
		expect(cmd).toBeDefined();

		const before = plugin.getColorRevision();
		await cmd!.callback?.();

		expect(plugin.getColorRevision()).toBe(before + 1);
	});

	it("getColorRevision bumps on resetColorState and stays monotonic", async () => {
		const { plugin } = await makeLoadedPlugin();

		plugin.resetColorState();
		expect(plugin.getColorRevision()).toBe(1);
		plugin.resetColorState();
		expect(plugin.getColorRevision()).toBe(2);

		// Never decreases across triggers.
		const afterReset = plugin.getColorRevision();
		app_trigger_css_change(plugin);
		expect(plugin.getColorRevision()).toBeGreaterThan(afterReset);
	});

	it("getTargetColorMap returns the same memoized instance across repeated calls at constant revision", async () => {
		const { plugin } = await makeLoadedPlugin();

		getColor("Alice", plugin.settings, true);
		getColor("Bob", plugin.settings, true);
		expect(plugin.getColorRevision()).toBe(0);

		const first = plugin.getTargetColorMap();
		const second = plugin.getTargetColorMap();
		const third = plugin.getTargetColorMap();
		expect(second).toBe(first);
		expect(third).toBe(second);
	});

	it("getTargetColorMap memo survives zero-effect API calls", async () => {
		const { plugin } = await makeLoadedPlugin();

		getColor("Alice", plugin.settings, true);
		const usageSizeAfterPin = colorUsageMap.size;
		const first = plugin.getTargetColorMap();

		// Zero-read/write API calls between memo reads: cache-hit read,
		// zero-write prediction read, batch read.
		expect(plugin.getColorForLinkText("Alice")).toBeDefined();
		expect(plugin.getColorForLinkText("Never Colored Before")).toMatch(/^#[0-9a-f]{6}$/i);
		plugin.getApi().getColorsForLinks(["Alice", "Other"]);
		expect(plugin.getColorRevision()).toBe(0);

		const second = plugin.getTargetColorMap();
		expect(second).toBe(first);
		// The zero-write contract still holds after the round trip (the pin
		// itself deliberately wrote via the rendering path before the reads).
		expect(textColorMap.size).toBe(1);
		expect(linkPaletteIndexMap.size).toBe(1);
		expect(colorUsageMap.size).toBe(usageSizeAfterPin);
	});

	it("getTargetColorMap rebuilds after a reroll command (revision bump invalidates the memo)", async () => {
		const { plugin, commands } = await makeLoadedPlugin();

		getColor("Alice", plugin.settings, true);
		const before = plugin.getTargetColorMap();
		expect(before.size).toBe(1);

		const cmd = commands.find((c) => c.id === "reroll-colors");
		await cmd!.callback?.();
		expect(plugin.getColorRevision()).toBe(1);

		const after = plugin.getTargetColorMap();
		expect(after).not.toBe(before);
		// resetColorState cleared the caches; nothing re-pinned in this mock.
		expect(after.size).toBe(0);
	});

	it("getTargetColorMap rebuilds after a theme change (css-change handler)", async () => {
		const { plugin, app } = await makeLoadedPlugin();

		getColor("Alice", plugin.settings, true);
		const before = plugin.getTargetColorMap();
		expect(before.size).toBe(1);

		app.workspace.trigger("css-change");
		expect(plugin.getColorRevision()).toBe(1);

		const after = plugin.getTargetColorMap();
		expect(after).not.toBe(before);
		// The handler cleared the color caches; nothing re-pinned in this mock.
		expect(after.size).toBe(0);
	});

	it("rebuilds the memo once after a precompute run pins colors, bumping the revision exactly once", async () => {
		const { plugin, app } = await makeLoadedPlugin();

		// The precompute path reads file content through vault.cachedRead.
		(app.vault as unknown as { cachedRead: () => Promise<string> }).cachedRead = () =>
			Promise.resolve("Intro [[Alice Note]] and [[Bob Note]]");

		const before = plugin.getTargetColorMap();
		expect(before.size).toBe(0);

		const leaf = {
			view: { file: { path: "Folder/Note.md", parent: { path: "Folder" } } },
		};
		app.workspace.trigger("active-leaf-change", leaf);

		// The handler is async; wait until the precompute run bumped the
		// revision — exactly once for the whole run, not per pinned link.
		await vi.waitFor(() => expect(plugin.getColorRevision()).toBe(1));

		const after = plugin.getTargetColorMap();
		expect(after).not.toBe(before);
		expect(after.get("alice note")).toBe(plugin.getColorForLinkText("Alice Note"));
		expect(after.get("bob note")).toBe(plugin.getColorForLinkText("Bob Note"));
	});

	it("getTargetColorMap content equals a fresh rebuild", async () => {
		const { plugin } = await makeLoadedPlugin();

		getColor("Alice", plugin.settings, true);
		getColor("MD - Chapter One", plugin.settings, true);

		const memoized = plugin.getTargetColorMap();
		// buildTargetColorMap() runs the full O(cache) build the memo skips.
		expect(memoized).toEqual(buildTargetColorMap());
	});

	it("view update clears caches on hash-mode change and bumps the revision (empty viewport)", async () => {
		const { plugin } = await makeLoadedPlugin();

		getColor("Alice", plugin.settings, true);
		const stale = plugin.getTargetColorMap();
		expect(stale.size).toBe(1);

		// The view instance already exists when the setting flips (an open
		// editor); its constructor build painted with the old mode.
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView();
		const view = new ViewClass(fakeView);
		const fakeState = { field: () => undefined } as unknown as EditorState;

		// Settings changed the hash mode; the next CM6 ViewPlugin update()
		// detects it against the hash mode this instance last painted with.
		plugin.settings.hashMode = "random";

		// Drive the real view-plugin state class with a fake EditorView whose
		// viewport is empty: no decorations are built, nothing re-pins.
		view.update({
			docChanged: false,
			viewportChanged: false,
			focusChanged: false,
			startState: fakeState,
			state: fakeState,
			view: fakeView,
		} as unknown as ViewUpdate);

		// The caches were wiped with no pinning pass, so exactly the hash-mode
		// branch bumped the revision.
		expect(plugin.getColorRevision()).toBe(1);
		const after = plugin.getTargetColorMap();
		expect(after).not.toBe(stale);
		expect(after.size).toBe(0);
	});

	it("view update rebuilds when the indicator revision bump lands (async backfill path)", async () => {
		const { plugin } = await makeLoadedPlugin();
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView();
		const view = new ViewClass(fakeView); // constructor build syncs the tracking
		const adapter = plugin.indicatorAdapter!;
		// sourcePathFromView is consulted exactly once per buildDecorations —
		// a call count proxy for "the decorations were rebuilt".
		const buildSpy = vi.spyOn(adapter, "sourcePathFromView");
		const fakeState = { field: () => undefined } as unknown as EditorState;
		const drive = () =>
			view.update({
				docChanged: false,
				viewportChanged: false,
				focusChanged: false,
				startState: fakeState,
				state: fakeState,
				view: fakeView,
			} as unknown as ViewUpdate);

		// refreshIndicators() dispatches flagless `{}` updates; without the
		// indicator term this update would NOT rebuild.
		drive();
		expect(buildSpy).not.toHaveBeenCalled();

		bumpIndicatorRevision(); // async backfill fill lands
		drive();
		expect(buildSpy).toHaveBeenCalledTimes(1);

		// Revision tracked: no rebuild loop on subsequent flagless updates.
		drive();
		expect(buildSpy).toHaveBeenCalledTimes(1);
	});

	it("repaints every live view instance after a reroll changes the seed", async () => {
		const { plugin } = await makeLoadedPlugin();
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView();
		const fakeState = { field: () => undefined } as unknown as EditorState;
		const view1 = new ViewClass(fakeView);
		const view2 = new ViewClass(fakeView);
		// sourcePathFromView is consulted exactly once per buildDecorations —
		// a call count proxy for "the decorations were rebuilt".
		const adapter = plugin.indicatorAdapter!;
		const buildSpy = vi.spyOn(adapter, "sourcePathFromView");
		const drive = (view: { update: (u: ViewUpdate) => void }) =>
			view.update({
				docChanged: false,
				viewportChanged: false,
				focusChanged: false,
				startState: fakeState,
				state: fakeState,
				view: fakeView,
			} as unknown as ViewUpdate);

		// Reroll: a new seed lands and forceViewUpdate() dispatches flagless
		// `{}` updates to every leaf. Per-instance tracking must rebuild BOTH
		// views — module-level sentinels let the first update consume the
		// change signal and left every other view stale.
		plugin.settings.customSeed += 1;
		drive(view1);
		expect(buildSpy).toHaveBeenCalledTimes(1);
		drive(view2);
		expect(buildSpy).toHaveBeenCalledTimes(2);

		// Both views absorbed the new seed: no rebuild loop afterwards.
		drive(view1);
		drive(view2);
		expect(buildSpy).toHaveBeenCalledTimes(2);
	});

	it("resetColorState forces one rebuild per live view even without a seed change", async () => {
		const { plugin } = await makeLoadedPlugin();
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView();
		const fakeState = { field: () => undefined } as unknown as EditorState;
		const view1 = new ViewClass(fakeView);
		const view2 = new ViewClass(fakeView);
		const adapter = plugin.indicatorAdapter!;
		const buildSpy = vi.spyOn(adapter, "sourcePathFromView");
		const drive = (view: { update: (u: ViewUpdate) => void }) =>
			view.update({
				docChanged: false,
				viewportChanged: false,
				focusChanged: false,
				startState: fakeState,
				state: fakeState,
				view: fakeView,
			} as unknown as ViewUpdate);

		// "Reset color cache" clears the caches WITHOUT changing the seed;
		// the paint-generation bump is the per-instance rebuild signal.
		plugin.resetColorState();
		drive(view1);
		drive(view2);
		expect(buildSpy).toHaveBeenCalledTimes(2);

		// Idempotent: the generation is absorbed by the rebuilds above.
		drive(view1);
		drive(view2);
		expect(buildSpy).toHaveBeenCalledTimes(2);
	});

	it("wipes hash-mode caches once across views while every view repaints", async () => {
		const { plugin } = await makeLoadedPlugin();

		getColor("Alice", plugin.settings, true);
		expect(plugin.getTargetColorMap().size).toBe(1);

		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView();
		const fakeState = { field: () => undefined } as unknown as EditorState;
		const view1 = new ViewClass(fakeView);
		const view2 = new ViewClass(fakeView);
		const adapter = plugin.indicatorAdapter!;
		const buildSpy = vi.spyOn(adapter, "sourcePathFromView");
		const drive = (view: { update: (u: ViewUpdate) => void }) =>
			view.update({
				docChanged: false,
				viewportChanged: false,
				focusChanged: false,
				startState: fakeState,
				state: fakeState,
				view: fakeView,
			} as unknown as ViewUpdate);

		// "strict-acronym" is not used by any other test, so the module-level
		// wipedHashMode guard is un-poisoned for this value regardless of
		// what earlier tests wiped.
		plugin.settings.hashMode = "strict-acronym";

		drive(view1);
		expect(buildSpy).toHaveBeenCalledTimes(1);
		// The first stale view ran the wipe: exactly one revision bump.
		expect(plugin.getColorRevision()).toBe(1);

		drive(view2);
		expect(buildSpy).toHaveBeenCalledTimes(2);
		// The second view repaints but does NOT re-wipe: the guard keeps the
		// wipe at one per mode value instead of once per view instance.
		expect(plugin.getColorRevision()).toBe(1);
		expect(plugin.getTargetColorMap().size).toBe(0);
	});

	it("forceViewUpdate dispatches the empty transaction on mobile too", async () => {
		const app = makeApp();
		app.isMobile = true;
		const plugin = new LinkColorPlugin(app as unknown as object, MANIFEST);
		await plugin.onload();

		// Reading-view passes touch real DOM leaves; this test only proves the
		// CM6 dispatch reaches the (mocked) mobile editor.
		const spied = plugin as unknown as {
			recolorAllReadingViews: () => void;
			setupReadingViewObservers: () => void;
		};
		vi.spyOn(spied, "recolorAllReadingViews").mockImplementation(() => {});
		vi.spyOn(spied, "setupReadingViewObservers").mockImplementation(() => {});

		const dispatch = vi.fn();
		const leaf = {
			view: Object.assign(new MarkdownView(), { editor: { cm: { dispatch } } }),
		};
		(app.workspace as unknown as {
			iterateAllLeaves: (cb: (l: unknown) => void) => void;
		}).iterateAllLeaves = (cb) => cb(leaf);

		// Regression: the old `if (!this.isMobile)` guard skipped this dispatch
		// entirely on mobile, so flagless updates never arrived there.
		await plugin.forceViewUpdate();
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(dispatch).toHaveBeenCalledWith({});
	});

	it("getTargetColorMap keeps the newest color after a palette change (last entry wins)", async () => {
		const { plugin } = await makeLoadedPlugin();

		// Generation A: the text pinned under the current palette.
		getColor("Alice", plugin.settings, true);
		const genAColor = plugin.getColorForLinkText("Alice")!;
		const stale = plugin.getTargetColorMap();
		expect(stale.get("alice")).toBe(genAColor);

		// Palette change without a cache clear: the same cleaned text is pinned
		// under a NEW cache-key generation while the old-generation entries
		// stay in the caches. No pinning pass runs, so no bump happens; the
		// rebuild is forced by the live-size guard (memo 1 entry vs cache 2).
		plugin.settings.palette = "perceptual_vibrant";
		const genBColor = getColor("Alice", plugin.settings, true);
		// Premise for the pin below: the two palettes disagree on this text.
		expect(genBColor).not.toBe(genAColor);

		const map = plugin.getTargetColorMap();
		expect(map).not.toBe(stale);
		expect(map.get("alice")).toBe(genBColor);
		expect(map.get("alice")).not.toBe(genAColor);
		// Two cache-key generations collapse to one text entry.
		expect(map.size).toBe(1);
	});

	it("getTargetColorMap guard compares the live cache size: stale at-cap swap passes, bare clear rebuilds", async () => {
		const { plugin } = await makeLoadedPlugin();

		// Small tier in this mock vault: the color caches hold 2000 entries.
		const cap = getCurrentConfig().maxCacheSize;
		for (let i = 0; i < cap; i++) {
			getColor(`Note ${i}`, plugin.settings, true);
		}
		const memo = plugin.getTargetColorMap();
		expect(memo.size).toBe(cap);
		expect(plugin.getTargetColorMap()).toBe(memo); // O(1) hit at constant revision
		expect(plugin.getColorRevision()).toBe(0);

		// At-cap swap: one more pin evicts the LRU tail ("note 0") without
		// changing either cache's size — and without a bump, since no pinning
		// pass ran. The live-size compare passes, so the memo still serves the
		// pre-swap instance: this is the documented undetected case
		// (same-size mutation, no revision change; self-heals at the next bump).
		getColor("Extra Note", plugin.settings, true);
		expect(textColorMap.size).toBe(cap); // eviction swap keeps the size at cap
		expect(plugin.getColorRevision()).toBe(0);
		const afterSwap = plugin.getTargetColorMap();
		expect(afterSwap).toBe(memo);
		expect(afterSwap.has("note 0")).toBe(true); // evicted text still served
		expect(afterSwap.has("extra note")).toBe(false);

		// The guard does catch any size mismatch at constant revision — e.g. a
		// bare cache clear that skipped its bump (the backstop for missed
		// bumps, which the recorded at-build size missed entirely):
		textColorMap.clear();
		linkPaletteIndexMap.clear();
		expect(plugin.getTargetColorMap()).not.toBe(memo);
		expect(plugin.getTargetColorMap()).not.toBe(afterSwap);
		expect(plugin.getTargetColorMap().size).toBe(0);
	});

	it("precompute run with all cache hits does not bump the revision; a run pinning a new color bumps exactly once", async () => {
		const { plugin, app } = await makeLoadedPlugin();

		// Pre-pin from the rendering path so the first precompute run finds
		// every link already cached.
		getColor("Alice Note", plugin.settings, true);
		getColor("Bob Note", plugin.settings, true);
		const stale = plugin.getTargetColorMap();
		const before = plugin.getColorRevision();
		expect(before).toBe(0);

		// The mock serves file content keyed by path and counts reads, so the
		// all-hits run can be proven to execute (it pins nothing, so it has no
		// revision signal to wait on).
		let reads = 0;
		const contentByPath: Record<string, string> = {
			"Folder/A.md": "Intro [[Alice Note]] and [[Bob Note]]",
			"Folder/B.md": "Intro [[Alice Note]] and [[Bob Note]] and [[Charlie Note]]",
		};
		(app.vault as unknown as {
			cachedRead: (file: { path: string }) => Promise<string>;
		}).cachedRead = (file) => {
			reads++;
			return Promise.resolve(contentByPath[file.path] ?? "");
		};

		const leafWith = (path: string) => ({
			view: { file: { path, parent: { path: "Folder" } } },
		});

		// Run 1 (Folder/A.md): every getColor call is a cache hit → no
		// membership delta → no bump for the whole run.
		app.workspace.trigger("active-leaf-change", leafWith("Folder/A.md"));
		await vi.waitFor(() => expect(reads).toBeGreaterThan(0));
		expect(plugin.getColorRevision()).toBe(before);
		expect(plugin.getTargetColorMap()).toBe(stale); // memo survives: no rebuild

		// Run 2 (Folder/B.md): same links plus one NEW text → exactly one bump.
		app.workspace.trigger("active-leaf-change", leafWith("Folder/B.md"));
		await vi.waitFor(() => expect(plugin.getColorRevision()).toBe(before + 1));
		expect(plugin.getColorRevision()).toBe(before + 1);
		const newer = plugin.getTargetColorMap();
		expect(newer).not.toBe(stale);
		expect(newer.get("charlie note")).toBe(plugin.getColorForLinkText("Charlie Note"));
	});

	it("reroll command fires the recolor event only after precompute repopulates the caches", async () => {
		const { plugin, app, commands } = await makeLoadedPlugin();

		// Precompute reads file content; the active file pins the cache.
		(app.vault as unknown as { cachedRead: () => Promise<string> }).cachedRead = () =>
			Promise.resolve("Intro [[Alice Note]]");
		(app.workspace as unknown as { getActiveFile: () => unknown }).getActiveFile = () => ({
			path: "Note.md",
		});

		const fired: Array<{ reason?: string; cacheSize: number }> = [];
		app.workspace.on("link-colorer:recolor", (payload) => {
			fired.push({
				reason: (payload as { reason?: string } | undefined)?.reason,
				cacheSize: textColorMap.size,
			});
		});

		const cmd = commands.find((c) => c.id === "reroll-colors");
		await cmd!.callback?.();

		// The 'reroll' event fired exactly once, AFTER the precompute run pinned
		// "Alice Note" (cacheSize > 0 at fire time — previously it fired while
		// the caches were still empty).
		const rerollEvents = fired.filter((event) => event.reason === "reroll");
		expect(rerollEvents.length).toBe(1);
		expect(rerollEvents[0]!.cacheSize).toBeGreaterThan(0);
		expect(textColorMap.size).toBe(rerollEvents[0]!.cacheSize);
	});

	it("getDisplayColorForLink returns the repaired page color while getColorForLink returns the base", async () => {
		const { plugin } = await makeLoadedPlugin();
		const settings = plugin.settings;

		// Find a deterministic near-collision pair whose repair actually shifts
		// the second target (some hues have tiny in-gamut ladders; skip those).
		const predictions = new Map<string, string>();
		for (let i = 0; i < 600; i++) {
			const text = `Pair Note ${i}`;
			predictions.set(
				text,
				computeColorWithoutCaching(text.toLowerCase(), settings, true, settings.customSeed).color,
			);
		}
		const texts = [...predictions.keys()];
		let textA = "";
		let textB = "";
		let shifted = "";
		outer: for (let i = 0; i < texts.length; i++) {
			for (let j = i + 1; j < texts.length; j++) {
				const a = predictions.get(texts[i]!)!;
				const b = predictions.get(texts[j]!)!;
				if (deltaE2000(srgbHexToCielab(a), srgbHexToCielab(b)) >= 12) continue;
				const finalColors = repairPageColors([texts[i]!, texts[j]!], (t) => predictions.get(t)!, {
					enabled: true,
					threshold: 12,
				});
				const second = finalColors.get(texts[j]!)!;
				if (second !== b) {
					textA = texts[i]!;
					textB = texts[j]!;
					shifted = second;
					break outer;
				}
			}
		}
		expect(textB).not.toBe("");

		// Pin both base colors exactly like the render path does (recordStats).
		const baseA = getColor(textA, settings, true, false, true);
		const baseB = getColor(textB, settings, true, false, true);

		expect(shifted).not.toBe(baseB); // premise: the walk really shifted B

		recordPageColors(
			"Page.md",
			repairPageColors([textA, textB], (t) => predictions.get(t)!, {
				enabled: true,
				threshold: 12,
			}),
			settings,
		);

		const api = plugin.getApi();
		// Base color API: the cached WCAG base.
		expect(api.getColorForLink(textB)).toBe(baseB);
		// Display color API: the exact repaired hex the CM6 decoration paints.
		expect(api.getDisplayColorForLink!(textB, { sourcePath: "Page.md" })).toBe(shifted);
		expect(api.getDisplayColorForLink!(textA, { sourcePath: "Page.md" })).toBe(baseA);
	});

	it("getPageColors mirrors the CM6-registered page map for the active file", async () => {
		const { plugin, app } = await makeLoadedPlugin();
		(app.workspace as unknown as { getActiveFile: () => unknown }).getActiveFile = () => ({
			path: "Active.md",
		});
		recordPageColors("Active.md", new Map([["Some Note", "#abcdef"]]), plugin.settings);

		expect(plugin.getApi().getPageColors!().get("some note")).toBe("#abcdef");
		expect(plugin.getApi().getColorRevision!()).toBe(plugin.getColorRevision());
	});

	it("a CM6 view with no owning file never records — the active file's snapshot is untouched", async () => {
		const { plugin, app } = await makeLoadedPlugin();
		(app.workspace as unknown as { getActiveFile: () => unknown }).getActiveFile = () => ({
			path: "Active.md",
		});
		recordPageColors("Active.md", new Map([["Pinned Note", "#abcdef"]]), plugin.settings);

		// Editor view without an owning file (state.field → undefined ⇒
		// sourcePathFromView → null): must NOT record under the active file's
		// path (Canvas cards, plugin editors, startup views before the adapter
		// had a file) — that would clobber the registry snapshot.
		const ViewClass = createLinkColorViewClass(plugin, false);
		new ViewClass(makeFakeView("Intro [[Canvas Card Note]]"));

		const map = plugin.getApi().getPageColors!("Active.md");
		expect(map.size).toBe(1);
		expect(map.get("pinned note")).toBe("#abcdef");
	});

	it("the reading-view repair contrast gate honors a non-default minContrastRatio (3.0)", async () => {
		// enforceContrast off: raw (sub-4.5) colors reach the repair walk, which
		// is where a 3.0 gate actually differs from the old hardcoded 4.5.
		const { plugin } = await makeLoadedPlugin({
			enforceContrast: false,
			minContrastRatio: 3.0,
			repairDeltaEThreshold: 6,
		});
		const settings = plugin.settings;

		// Find a near-collision pair (ΔE < 6 ⇒ repair engages) whose SECOND
		// base's ladder has its first ΔE-clearing rung in the [3.0, 4.5)
		// contrast band — the case where the old hardcoded 4.5 gate would pick
		// a different rung than the new 3.0 gate.
		const predictions = new Map<string, string>();
		for (let i = 0; i < 400; i++) {
			const text = `Gate Note ${i}`;
			predictions.set(
				text,
				computeColorWithoutCaching(text.toLowerCase(), settings, true, settings.customSeed).color,
			);
		}
		const texts = [...predictions.keys()];
		let textA = "";
		let textB = "";
		let baseB = "";
		let discriminating: string | undefined;
		outer: for (let i = 0; i < texts.length; i++) {
			for (let j = i + 1; j < texts.length; j++) {
				const a = predictions.get(texts[i]!)!;
				const b = predictions.get(texts[j]!)!;
				if (deltaE2000(srgbHexToCielab(a), srgbHexToCielab(b)) >= 6) continue;
				const ladder = buildVariantLadder(b.toLowerCase());
				// The walk picks the FIRST ΔE-clearing rung passing the gate (the
				// ladder is ΔE-ordered). Discriminating case: that first rung has
				// contrast in [3.0, 4.5) — the new 3.0 gate accepts it where the
				// old hardcoded 4.5 gate would reject it and pick a later rung.
				const firstClearing = ladder.find(
					(hex) => deltaE2000(srgbHexToCielab(hex), srgbHexToCielab(b)) >= 6,
				);
				const firstContrast = firstClearing
					? contrastRatio(firstClearing, THEME_BACKGROUNDS.dark)
					: 0;
				if (firstClearing && firstContrast >= 3.0 && firstContrast < 4.5) {
					textA = texts[i]!;
					textB = texts[j]!;
					baseB = b;
					discriminating = firstClearing;
					break outer;
				}
			}
		}
		expect(textB).not.toBe("");
		expect(discriminating).toBeDefined();

		// Pin both raw bases exactly like the render path (recordStats); with
		// enforceContrast off the caches hold the raw colors.
		expect(getColor(textA, settings, true, false, true)).toBe(predictions.get(textA));
		expect(getColor(textB, settings, true, false, true)).toBe(baseB);

		// Drive the real reading-view pass (colorLinksInElement) — dark mode is
		// set by the shared beforeEach.
		const processors = (
			plugin as unknown as { markdownPostProcessors: Array<(el: unknown, ctx: unknown) => void> }
		).markdownPostProcessors;
		const anchors = [textA, textB].map((t) => makeAnchorStub(t));
		processors[0]!({ querySelectorAll: () => anchors.map((a) => a.el) }, { sourcePath: "" });

		const paintedA = anchors[0]!.styleCalls.find(([prop]) => prop === "color")![1];
		const paintedB = anchors[1]!.styleCalls.find(([prop]) => prop === "color")![1];
		expect(paintedA).toBe(predictions.get(textA)); // first keeps its base
		// The gate-aware pick: the 3.0-passing rung, not the 4.5-degraded one.
		expect(paintedB).toBe(discriminating);
	});
});

/** Minimal <a> stub for driving colorLinksInElement without a DOM. */
function makeAnchorStub(target: string) {
	const styleCalls: Array<[prop: string, value: string, priority: string]> = [];
	const el = {
		getAttribute: (name: string) => (name === "data-href" ? target : null),
		textContent: target,
		style: {
			setProperty: (prop: string, value: string, priority?: string) => {
				styleCalls.push([prop, value, priority ?? ""]);
			},
		},
		classList: {
			remove: (_cls: string) => {},
			add: (_cls: string) => {},
		},
	};
	return { el, styleCalls };
}

/** Small helper for triggering the css-change handler on a loaded plugin. */
function app_trigger_css_change(plugin: LinkColorPlugin): void {
	const app = (plugin as unknown as { app: TestApp }).app;
	app.workspace.trigger("css-change");
}
