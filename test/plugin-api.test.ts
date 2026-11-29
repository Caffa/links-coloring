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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LinkColorPlugin from "../src/main";
import { LINK_COLORER_API_VERSION, buildTargetColorMap } from "../src/public-api";
import {
	colorUsageMap,
	getColor,
	linkPaletteIndexMap,
	resetDarkModeRevision,
	textColorMap,
} from "../src/color-core";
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
		workspace: {
			getActiveFile: () => null,
			updateOptions: () => {},
			iterateRootLeaves: (_cb: unknown) => {},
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

describe("plugin color primitive API", () => {
	beforeEach(() => {
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetDarkModeRevision();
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
});

/** Small helper for triggering the css-change handler on a loaded plugin. */
function app_trigger_css_change(plugin: LinkColorPlugin): void {
	const app = (plugin as unknown as { app: TestApp }).app;
	app.workspace.trigger("css-change");
}
