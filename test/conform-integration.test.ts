/**
 * Integration regression tests for the WCAG conformance contract at the REAL
 * main.ts call sites: the reading-view markdown post-processor
 * (colorLinksInElement), the Live Preview completed-link recordStats write-back
 * plus repair walk (buildDecorations), and the Live Preview partial (unclosed)
 * link paint path.

 * Conformance happens at color-computation time (color-core getColor /
 * computeColorWithoutCaching conform via ensureContrast before caching), and
 * main.ts must NOT re-conform: on a cap-exhausted light-theme color a second
 * ensureContrast shifts the color again (ensureContrast is not idempotent
 * there). Reverting main.ts to the double-conforming state (the two
 * repairPageColors conformBase options + the partial-paint ensureContrast
 * wrapper) makes painted colors diverge from the caches/public API, and these
 * tests fail — that divergence is exactly what they pin.

 * Drives the CM6 view class with the same fake-view harness as
 * test/scroll-stability.test.ts (hand-rolled wiki-link syntax tree, no DOM),
 * and the reading view via the markdown post-processor callback captured by
 * test/obsidian-mock.ts.
 */
import { readFileSync } from "node:fs";
import type { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LinkColorPlugin, { createLinkColorViewClass } from "../src/main";
import { contrastRatio } from "../src/color-distance";
import {
	colorUsageMap,
	getColor,
	linkPaletteIndexMap,
	resetDarkModeRevision,
	textColorMap,
} from "../src/color-core";
import { DEFAULT_SETTINGS, type LinkColorSettings, PALETTES } from "../src/settings-data";
import {
	applyAggressiveVariant,
	buildCacheKey,
	djb2Hash,
	hashStrictFull,
} from "../src/color-utils";
import {
	ensureContrast,
	MIN_CONTRAST_RATIO,
	resetPageRepairState,
	THEME_BACKGROUNDS,
} from "../src/page-repair";
import { clearPageColors, recordPageColors } from "../src/page-color-registry";
import { UNRESOLVED_CLASS } from "../src/link-resolution";
import { muteColor } from "../src/unresolved-mute";

const MANIFEST = JSON.parse(
	readFileSync(new URL("../manifest.json", import.meta.url), "utf8"),
) as { id: string; version: string };

type Handler = (...args: unknown[]) => void | Promise<void>;

interface FakeTreeNode {
	from: number;
	to: number;
	type: string;
}

interface FakeSyntaxTree {
	iterate(spec: { enter: (node: { from: number; to: number; type: { name: string } }) => unknown }): void;
}

// Mutable holder read by the mocked @codemirror/language (vi.hoisted keeps
// it available inside the factory). Each test installs the tree it needs.
const treeHolder = vi.hoisted(() => ({
	tree: null as FakeSyntaxTree | null,
}));
vi.mock("@codemirror/language", () => ({
	syntaxTree: () => treeHolder.tree,
	syntaxTreeAvailable: () => true,
}));

/** Completed wiki-link tree (same shapes as test/scroll-stability.test.ts). */
function linkTreeFor(docText: string): FakeSyntaxTree {
	const nodes: FakeTreeNode[] = [];
	const pattern = /\[\[([^\]]*)\]\]/g;
	let match: RegExpExecArray | null = null;
	while ((match = pattern.exec(docText)) !== null) {
		const open = match.index;
		const close = pattern.lastIndex - 2; // start of "]]"
		const inner = match[1] ?? "";
		nodes.push({ from: open, to: open + 2, type: "formatting-link-start" });
		nodes.push({ from: open + 2, to: close, type: "link" });
		nodes.push({ from: close, to: close + 2, type: "formatting-link-end" });
	}
	const emit = (node: FakeTreeNode) =>
		({ from: node.from, to: node.to, type: { name: node.type } });
	return {
		iterate(spec) {
			for (const node of nodes) spec.enter(emit(node));
		},
	};
}

/** Tree for an UNCLOSED (partial) wiki link: `[[` start plus one text run. */
function wikiTreeFor(docText: string, partialOpenIndex: number): FakeSyntaxTree {
	const nodes: FakeTreeNode[] = [];
	nodes.push({ from: partialOpenIndex, to: partialOpenIndex + 2, type: "formatting-link-start" });
	nodes.push({ from: partialOpenIndex + 2, to: docText.length, type: "link" });
	const emit = (node: FakeTreeNode) =>
		({ from: node.from, to: node.to, type: { name: node.type } });
	return {
		iterate(spec) {
			for (const node of nodes) spec.enter(emit(node));
		},
	};
}

/** App mock with the same handler-capture mechanics as scroll-stability tests. */
function makeApp() {
	const handlers = new Map<string, Handler[]>();
	return {
		isMobile: false,
		vault: {
			getMarkdownFiles: () => [] as unknown[],
			cachedRead: () => Promise.resolve("") as Promise<string>,
		},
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

async function makeLoadedPlugin(settings?: Record<string, unknown>) {
	const app = makeApp();
	const plugin = new LinkColorPlugin(app as unknown as object, MANIFEST);
	if (settings) {
		(plugin as unknown as { loadData: () => Promise<unknown> }).loadData = () =>
			Promise.resolve(settings);
	}
	await plugin.onload();
	return { plugin, app };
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
 * EditorView stub with the state surface buildDecorations needs (doc length
 * and text for the target scan, sliceDoc for parse-loop text, field() for
 * sourcePathFromView) and a single visible range covering the whole doc.
 */
function makeFakeView(docText: string): EditorView {
	return {
		visibleRanges: [{ from: 0, to: docText.length }],
		state: {
			doc: { length: docText.length, toString: () => docText },
			sliceDoc: (from: number, to: number) => docText.slice(from, to),
			field: () => undefined,
		},
	} as unknown as EditorView;
}

interface PaintedSpan {
	from: number;
	to: number;
	className: string;
	color: string;
}

/** Decode a DecorationSet into its painted spans (class + inline color). */
function paintedSpans(set: DecorationSet): PaintedSpan[] {
	const out: PaintedSpan[] = [];
	const cursor = set.iter();
	while (cursor.value) {
		const spec = (cursor.value as Decoration).spec;
		out.push({
			from: cursor.from,
			to: cursor.to,
			className: (spec.class as string) ?? "",
			color: ((spec.attributes?.style as string) ?? "").match(/color:(#\w+)/)?.[1] ?? "",
		});
		cursor.next();
	}
	return out;
}

/**
 * <a> stub for the post-processor pass: data-href target, style.setProperty
 * capture, and a classList the indicator sync can poke.
 */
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

// --- shared settings/raw-color helpers (mirrors test/public-api.test.ts) ---

// Light band high enough that the raw variants fail 4.5:1 on white and
// ensureContrast exhausts its shift cap — the non-idempotence regime the
// double-conform regression lives in.
const LIGHT_CAP_SETTINGS: LinkColorSettings = {
	...DEFAULT_SETTINGS,
	palette: "vibrant",
	ignorePrefix: false,
	hashMode: "strict-full",
	customSeed: 12345,
	lightLightnessMin: 60,
	lightLightnessMax: 65,
};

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

/** Raw (pre-conformance) variant color for `slot` at the given usage count. */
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

describe("conformance at the real main.ts call sites (light theme, cap-exhausted)", () => {
	beforeEach(() => {
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetDarkModeRevision();
		resetPageRepairState();
		clearPageColors();
		treeHolder.tree = { iterate: () => {} }; // safe default
		setDarkMode(false);
		vi.stubGlobal("window", {
			setTimeout: setTimeout.bind(globalThis),
			clearTimeout: clearTimeout.bind(globalThis),
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		clearDocument();
		vi.restoreAllMocks();
	});

	it("reading view post-processor paints the singly-conformed color (no double conform)", async () => {
		pinPaletteSlot(LIGHT_CAP_SETTINGS, false, 7); // vibrant.light[7] #00C853
		const text = "Cap Case";
		const raw = rawSlotColor(text, LIGHT_CAP_SETTINGS, false, 7, 1);
		// Precondition: the raw variant fails 4.5:1 on white in this band.
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);
		const conformed = ensureContrast(raw, THEME_BACKGROUNDS.light);

		const { plugin } = await makeLoadedPlugin(LIGHT_CAP_SETTINGS);
		const processors = (
			plugin as unknown as {
				markdownPostProcessors: Array<(el: unknown, ctx: unknown) => void>;
			}
		).markdownPostProcessors;
		expect(processors.length).toBeGreaterThan(0);

		const anchor = makeAnchorStub(text);
		const container = { querySelectorAll: () => [anchor.el] };
		processors[0]!(container, { sourcePath: "note.md" });

		const colorCall = anchor.styleCalls.find(([prop]) => prop === "color");
		expect(colorCall).toBeDefined();
		const [prop, painted, priority] = colorCall!;
		expect(prop).toBe("color");
		expect(priority).toBe("important");
		// The painted color is the singly-conformed hex — exactly the cached
		// base color the caches and the public API hold. Under the reverted
		// double-conforming main.ts (conformBase in colorLinksInElement) this
		// is shifted a second time and the equality breaks.
		expect(painted).toBe(conformed);
		expect(plugin.getColorForLinkText(text)).toBe(painted);
		expect(textColorMap.get(expectedCacheKey(text, LIGHT_CAP_SETTINGS, false))).toBe(painted);
		// Cap-exhausted premise: a second ensureContrast WOULD shift again.
		expect(ensureContrast(painted, THEME_BACKGROUNDS.light)).not.toBe(painted);
	});

	it("Live Preview completed link paints the recorded conformed color and pins both caches", async () => {
		const text = "Record A";
		const docText = `Intro [[${text}]] tail`;
		const cleaned = text.toLowerCase();
		// The recordStats write-back selects the slot by plain hash at usage 0.
		const slot = Math.abs(hashStrictFull(cleaned, LIGHT_CAP_SETTINGS.customSeed)) % 8;
		const raw = rawSlotColor(text, LIGHT_CAP_SETTINGS, false, slot, 0);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);
		const conformed = ensureContrast(raw, THEME_BACKGROUNDS.light);

		treeHolder.tree = linkTreeFor(docText);
		const { plugin } = await makeLoadedPlugin(LIGHT_CAP_SETTINGS);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(docText));

		const targets = paintedSpans(view.decorations).filter((span) =>
			span.className.includes("consistent-link-target"),
		);
		expect(targets.length).toBe(1);
		const painted = targets[0]!.color;
		// Painted color === the recordStats write-back color the caches/API
		// hold. Under the reverted main.ts the repair walk re-conforms the
		// cached base (conformBase) and this equality breaks.
		expect(painted).toBe(conformed);
		expect(plugin.getColorForLinkText(text)).toBe(painted);
		const key = expectedCacheKey(text, LIGHT_CAP_SETTINGS, false);
		expect(textColorMap.get(key)).toBe(painted);
		expect(linkPaletteIndexMap.get(key)).toBe(slot);
		// Cap-exhausted premise: a second ensureContrast WOULD shift again.
		expect(ensureContrast(painted, THEME_BACKGROUNDS.light)).not.toBe(painted);
	});

	it("Live Preview partial (unclosed) link paints conformed without pinning caches", async () => {
		const text = "Random Write";
		const docText = `Intro [[${text}`;
		const cleaned = text.toLowerCase();
		const slot = Math.abs(hashStrictFull(cleaned, LIGHT_CAP_SETTINGS.customSeed)) % 8;
		const raw = rawSlotColor(text, LIGHT_CAP_SETTINGS, false, slot, 0);
		expect(contrastRatio(raw, THEME_BACKGROUNDS.light)).toBeLessThan(MIN_CONTRAST_RATIO);
		const conformed = ensureContrast(raw, THEME_BACKGROUNDS.light);

		treeHolder.tree = wikiTreeFor(docText, 6);
		const { plugin } = await makeLoadedPlugin(LIGHT_CAP_SETTINGS);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(docText));

		const targets = paintedSpans(view.decorations).filter((span) =>
			span.className.includes("consistent-link-target"),
		);
		expect(targets.length).toBe(1);
		const painted = targets[0]!.color;
		// Painted color === the zero-write prediction (singly conformed). Under
		// the reverted main.ts the partial paint wraps getColor in a second
		// ensureContrast and this equality breaks.
		expect(painted).toBe(conformed);
		// The partial paint must not write caches...
		expect(textColorMap.size).toBe(0);
		expect(linkPaletteIndexMap.size).toBe(0);
		// ...and the public API still predicts the same color without writing.
		expect(plugin.getColorForLinkText(text)).toBe(painted);
		expect(textColorMap.size).toBe(0);
		expect(linkPaletteIndexMap.size).toBe(0);
		// Cap-exhausted premise: a second ensureContrast WOULD shift again.
		expect(ensureContrast(painted, THEME_BACKGROUNDS.light)).not.toBe(painted);
	});

	it("partial post-processor passes never overwrite the CM6-registered page map", async () => {
		// What the CM6 full-document buildDecorations pass recorded.
		recordPageColors(
			"Page.md",
			new Map([
				["Full Note A", "#112233"],
				["Full Note B", "#445566"],
			]),
			LIGHT_CAP_SETTINGS,
		);
		const { plugin } = await makeLoadedPlugin(LIGHT_CAP_SETTINGS);
		const processors = (
			plugin as unknown as { markdownPostProcessors: Array<(el: unknown, ctx: unknown) => void> }
		).markdownPostProcessors;
		expect(processors.length).toBeGreaterThan(0);

		// A per-section pass receives ONE link — this must color it but never
		// record (recordPage defaults false for post-processor passes).
		const anchor = makeAnchorStub("Full Note A");
		const container = { querySelectorAll: () => [anchor.el] };
		processors[0]!(container, { sourcePath: "Page.md" });
		expect(anchor.styleCalls.find(([prop]) => prop === "color")).toBeDefined();

		// The registry still holds exactly the CM6 full-document map.
		expect(plugin.api?.getPageColors?.("Page.md")?.size).toBe(2);
		expect(plugin.api?.getDisplayColorForLink?.("Full Note B", { sourcePath: "Page.md" })).toBe("#445566");
		expect(plugin.api?.getDisplayColorForLink?.("Full Note A", { sourcePath: "Page.md" })).toBe("#112233");
	});

	// --- missing-note (unresolved link) separation, reading-view pass ---

	/** Anchor stub that RECORDS class add/remove (the shared stub above no-ops them). */
	function makeRecordingAnchor(target: string) {
		const styleCalls: Array<[prop: string, value: string, priority: string]> = [];
		const removed: string[] = [];
		const added: string[] = [];
		const el = {
			getAttribute: (name: string) => (name === "data-href" ? target : null),
			textContent: target,
			style: {
				setProperty: (prop: string, value: string, priority?: string) => {
					styleCalls.push([prop, value, priority ?? ""]);
				},
				removeProperty: (prop: string) => {
					removed.push(prop);
				},
			},
			classList: {
				add: (cls: string) => added.push(cls),
				remove: (cls: string) => removed.push(`class:${cls}`),
			},
		};
		return { el, styleCalls, removed, added };
	}

	/** Fire the metadataCache "resolved" handler (flips the adapter's cold-start gate). */
	function makeResolutionReady(app: ReturnType<typeof makeApp>): void {
		const handlers = (app as unknown as { _handlers: Map<string, Handler[]> })._handlers;
		const resolved = handlers.get("resolved")?.[0];
		expect(resolved).toBeDefined();
		resolved!();
	}

	it("plain 'muted' desaturates WITHOUT the marker class; cold start stays vivid", async () => {
		const text = "Ghost Note";
		const { plugin } = await makeLoadedPlugin();
		const processors = (
			plugin as unknown as { markdownPostProcessors: Array<(el: unknown, ctx: unknown) => void> }
		).markdownPostProcessors;

		// Cold start: no "resolved" yet → everything vivid, class-free, and a
		// stale marker class from an earlier pass is cleared.
		const coldAnchor = makeRecordingAnchor(text);
		processors[0]!({ querySelectorAll: () => [coldAnchor.el] }, { sourcePath: "note.md" });
		const coldColor = coldAnchor.styleCalls.find(([prop]) => prop === "color")![1];
		expect(coldColor).toBe(getColor(text, plugin.settings, false));
		expect(coldAnchor.added).not.toContain(UNRESOLVED_CLASS);
		expect(coldAnchor.removed).toContain(`class:${UNRESOLVED_CLASS}`);

		// Index ready, resolver finds nothing → muted paint, NO marker class
		// (the body-class CSS gate handles Obsidian's own dimming).
		makeResolutionReady(plugin.app as ReturnType<typeof makeApp>);
		const anchor = makeRecordingAnchor(text);
		processors[0]!({ querySelectorAll: () => [anchor.el] }, { sourcePath: "note.md" });
		const colorCall = anchor.styleCalls.find(([prop]) => prop === "color")!;
		const expectedMuted = muteColor(
			coldColor,
			plugin.settings.unresolvedMuteStrength / 100,
			false,
			plugin.settings,
		);
		expect(colorCall[1].toLowerCase()).toBe(expectedMuted.toLowerCase());
		expect(colorCall[1].toLowerCase()).not.toBe(coldColor.toLowerCase());
		expect(anchor.added).not.toContain(UNRESOLVED_CLASS);
		expect(anchor.removed).toContain(`class:${UNRESOLVED_CLASS}`);
	});

	it("'marked' paints vivid WITH the marker class", async () => {
		const text = "Ghost Note";
		const { plugin } = await makeLoadedPlugin({ unresolvedStyle: "marked" });
		makeResolutionReady(plugin.app as ReturnType<typeof makeApp>);
		const processors = (
			plugin as unknown as { markdownPostProcessors: Array<(el: unknown, ctx: unknown) => void> }
		).markdownPostProcessors;
		const anchor = makeRecordingAnchor(text);
		processors[0]!({ querySelectorAll: () => [anchor.el] }, { sourcePath: "note.md" });
		const colorCall = anchor.styleCalls.find(([prop]) => prop === "color")!;
		expect(colorCall[1].toLowerCase()).toBe(
			getColor(text, plugin.settings, false).toLowerCase(),
		);
		expect(anchor.added).toContain(UNRESOLVED_CLASS);
	});

	it("'muted+marked' paints muted WITH the marker class", async () => {
		const text = "Ghost Note";
		const { plugin } = await makeLoadedPlugin({ unresolvedStyle: "muted+marked" });
		makeResolutionReady(plugin.app as ReturnType<typeof makeApp>);
		const processors = (
			plugin as unknown as { markdownPostProcessors: Array<(el: unknown, ctx: unknown) => void> }
		).markdownPostProcessors;
		const anchor = makeRecordingAnchor(text);
		processors[0]!({ querySelectorAll: () => [anchor.el] }, { sourcePath: "note.md" });
		const colorCall = anchor.styleCalls.find(([prop]) => prop === "color")!;
		const vivid = getColor(text, plugin.settings, false);
		const expectedMuted = muteColor(
			vivid,
			plugin.settings.unresolvedMuteStrength / 100,
			false,
			plugin.settings,
		);
		expect(colorCall[1].toLowerCase()).toBe(expectedMuted.toLowerCase());
		expect(colorCall[1].toLowerCase()).not.toBe(vivid.toLowerCase());
		expect(anchor.added).toContain(UNRESOLVED_CLASS);
	});

	it("unresolvedStyle 'native' clears the inline props instead of painting", async () => {
		const { plugin } = await makeLoadedPlugin({
			unresolvedStyle: "native",
		});
		makeResolutionReady(plugin.app as ReturnType<typeof makeApp>);
		const processors = (
			plugin as unknown as { markdownPostProcessors: Array<(el: unknown, ctx: unknown) => void> }
		).markdownPostProcessors;
		const anchor = makeRecordingAnchor("Ghost Note");
		processors[0]!({ querySelectorAll: () => [anchor.el] }, { sourcePath: "note.md" });
		// Nothing painted...
		expect(anchor.styleCalls.length).toBe(0);
		// ...all four inline props cleared (anchors are reused by the renderer)...
		for (const prop of ["color", "-webkit-text-fill-color", "--link-color", "--link-external-color"]) {
			expect(anchor.removed).toContain(prop);
		}
		// ...and no marker class.
		expect(anchor.added).not.toContain(UNRESOLVED_CLASS);
		expect(anchor.removed).toContain(`class:${UNRESOLVED_CLASS}`);
	});
});
