/**
 * Scroll-stability regression tests: decoration identity across rebuilds,
 * the full-document repair cache, full-doc target collection, the
 * plugin-only class-write ignore, and the refreshViews split (indicator
 * waves).

 * Drives the CM6 ViewPlugin state class with fake views/states so no DOM is
 * needed — same style as test/plugin-api.test.ts, plus a mocked
 * @codemirror/language returning a hand-rolled wiki-link syntax tree.
 */
import { readFileSync } from "node:fs";
import type { EditorState } from "@codemirror/state";
import type { Decoration, DecorationSet, EditorView, ViewUpdate } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Aliased to test/obsidian-mock.ts by vitest.config.ts.
import { MarkdownView, editorInfoField } from "obsidian";
import LinkColorPlugin, {
	collectDocumentTargets,
	createLinkColorViewClass,
	isPluginOnlyClassChange,
} from "../src/main";
import {
	INDICATOR_F_CLASS,
	INDICATOR_M_CLASS,
	bumpIndicatorRevision,
} from "../src/indicators";
import { UNRESOLVED_CLASS, bumpResolutionRevision } from "../src/link-resolution";
import { muteColor } from "../src/unresolved-mute";
import { clearPageColors, getPageColorMap } from "../src/page-color-registry";
import * as pageRepair from "../src/page-repair";
import { contrastRatio } from "../src/color-distance";
import {
	colorUsageMap,
	getColor,
	linkPaletteIndexMap,
	resetDarkModeRevision,
	textColorMap,
} from "../src/color-core";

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

/**
 * Hand-rolled wiki-link syntax tree: emits the node shapes the parse loop
 * matches (formatting-link-start / text / pipe / formatting-link-end), in
 * document order.
 */
function linkTreeFor(docText: string): FakeSyntaxTree {
	const nodes: FakeTreeNode[] = [];
	const pattern = /\[\[([^\]]*)\]\]/g;
	let match: RegExpExecArray | null = null;
	while ((match = pattern.exec(docText)) !== null) {
		const open = match.index;
		const close = pattern.lastIndex - 2; // start of "]]"
		const inner = match[1] ?? "";
		const pipe = inner.indexOf("|");
		if (pipe === -1) {
			nodes.push({ from: open, to: open + 2, type: "formatting-link-start" });
			nodes.push({ from: open + 2, to: close, type: "link" });
			nodes.push({ from: close, to: close + 2, type: "formatting-link-end" });
		} else {
			nodes.push({ from: open, to: open + 2, type: "formatting-link-start" });
			nodes.push({ from: open + 2, to: open + 2 + pipe, type: "link" });
			nodes.push({ from: open + 2 + pipe, to: open + 3 + pipe, type: "formatting-link-pipe" });
			nodes.push({ from: open + 3 + pipe, to: close, type: "link" });
			nodes.push({ from: close, to: close + 2, type: "formatting-link-end" });
		}
	}
	const emit = (node: FakeTreeNode) =>
		({ from: node.from, to: node.to, type: { name: node.type } });
	return {
		iterate(spec) {
			for (const node of nodes) spec.enter(emit(node));
		},
	};
}

/**
 * Tree for an UNCLOSED (partial) wiki link: `[[` start plus one text run to
 * the end of the doc, no `formatting-link-end` — the shape CM6 produces while
 * the user is still typing the target. Pass -1 for no partial.
 */
function wikiTreeFor(docText: string, partialOpenIndex = -1): FakeSyntaxTree {
	const nodes: FakeTreeNode[] = [];
	const pattern = /\[\[([^\]]*)\]\]/g;
	let match: RegExpExecArray | null = null;
	while ((match = pattern.exec(docText)) !== null) {
		const open = match.index;
		const close = pattern.lastIndex - 2; // start of "]]"
		const inner = match[1] ?? "";
		const pipe = inner.indexOf("|");
		if (pipe === -1) {
			nodes.push({ from: open, to: open + 2, type: "formatting-link-start" });
			nodes.push({ from: open + 2, to: close, type: "link" });
			nodes.push({ from: close, to: close + 2, type: "formatting-link-end" });
		} else {
			nodes.push({ from: open, to: open + 2, type: "formatting-link-start" });
			nodes.push({ from: open + 2, to: open + 2 + pipe, type: "link" });
			nodes.push({ from: open + 2 + pipe, to: open + 3 + pipe, type: "formatting-link-pipe" });
			nodes.push({ from: open + 3 + pipe, to: close, type: "link" });
			nodes.push({ from: close, to: close + 2, type: "formatting-link-end" });
		}
	}
	if (partialOpenIndex >= 0) {
		nodes.push({ from: partialOpenIndex, to: partialOpenIndex + 2, type: "formatting-link-start" });
		nodes.push({ from: partialOpenIndex + 2, to: docText.length, type: "link" });
	}
	const emit = (node: FakeTreeNode) =>
		({ from: node.from, to: node.to, type: { name: node.type } });
	return {
		iterate(spec) {
			for (const node of nodes) spec.enter(emit(node));
		},
	};
}

/** App mock with the same handler-capture mechanics as public-api tests. */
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
 * `sourcePath` feeds the editorInfoField read (null = view without an owner).
 */
function makeFakeView(docText: string, sourcePath: string | null = null): EditorView {
	return {
		visibleRanges: [{ from: 0, to: docText.length }],
		state: {
			doc: { length: docText.length, toString: () => docText },
			sliceDoc: (from: number, to: number) => docText.slice(from, to),
			field: (key: unknown) =>
				sourcePath !== null && key === editorInfoField
					? { file: { path: sourcePath } }
					: undefined,
		},
	} as unknown as EditorView;
}

/**
 * Decode a DecorationSet into readable `from..to class=…` strings. RangeSet
 * is not iterable — walk its cursor.
 */
function decodeDecorations(set: DecorationSet): string[] {
	const out: string[] = [];
	const cursor = set.iter();
	while (cursor.value) {
		out.push(
			`${cursor.from}..${cursor.to} ${((cursor.value as Decoration).spec.class as string) ?? ""}`,
		);
		cursor.next();
	}
	return out;
}

interface DriveFlags {
	docChanged?: boolean;
	viewportChanged?: boolean;
	focusChanged?: boolean;
	transactions?: Array<{
		changes: {
			iterChangedRanges(cb: (fromA: number, toA: number, fromB: number, toB: number) => void): void;
			mapPos(pos: number): number;
		};
	}>;
}

function manualTimerWindow() {
	const pending = new Set<{ fn: () => void; cancelled: boolean }>();
	return {
		pending,
		setTimeout: (fn: () => void) => {
			const t = { fn, cancelled: false };
			pending.add(t);
			return t;
		},
		clearTimeout: (t: { cancelled: boolean }) => {
			t.cancelled = true;
		},
		flush: () => {
			const armed = [...pending].filter((t) => !t.cancelled);
			pending.clear();
			for (const t of armed) t.fn();
			return armed.length;
		},
	};
}

/** Drive the real view-plugin update() with a flagless/flagged fake update. */
function driveUpdate(
	view: { update: (u: ViewUpdate) => void },
	viewArg: EditorView,
	flags: DriveFlags = {},
): void {
	const fakeState = { field: () => undefined } as unknown as EditorState;
	view.update({
		docChanged: flags.docChanged ?? false,
		viewportChanged: flags.viewportChanged ?? false,
		focusChanged: flags.focusChanged ?? false,
		transactions: flags.transactions ?? [],
		startState: fakeState,
		state: fakeState,
		view: viewArg,
	} as unknown as ViewUpdate);
}

describe("scroll stability (repair cache, identity guard, refresh split)", () => {
	beforeEach(() => {
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetDarkModeRevision();
		pageRepair.resetPageRepairState();
		treeHolder.tree = { iterate: () => {} }; // safe default
		setDarkMode(true);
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

	// --- diff guard ---

	it("preserves decoration identity across an equal flagless rebuild; docChanged replaces it", async () => {
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView(docText);
		const view = new ViewClass(fakeView);
		const first = view.decorations;
		expect(first.size).toBeGreaterThan(0);
		const adapter = plugin.indicatorAdapter!;
		const buildSpy = vi.spyOn(adapter, "sourcePathFromView");
		const buildsAfterConstructor = buildSpy.mock.calls.length;

		// Flagless signal (focus changed): rebuild runs, output is identical,
		// so the PREVIOUS DecorationSet instance must be kept.
		driveUpdate(view, fakeView, { focusChanged: true });
		expect(buildSpy.mock.calls.length).toBeGreaterThan(buildsAfterConstructor); // a rebuild really ran
		expect(view.decorations).toBe(first);

		// docChanged: replaced, even if the rebuilt content were equivalent.
		const docText2 = "Intro [[Bobby]] tail"; // Alice → Bobby, same length
		treeHolder.tree = linkTreeFor(docText2);
		const fakeView2 = makeFakeView(docText2);
		driveUpdate(view, fakeView2, {
			docChanged: true,
			transactions: [
				{
					changes: {
						iterChangedRanges: (cb) => cb(7, 12, 7, 12),
						mapPos: (pos) => pos,
					},
				},
			],
		});
		expect(view.decorations).not.toBe(first);
	});

	// --- full-document repair cache ---

	it("reuses the repair cache on a viewportChanged-only rebuild so shades do not flip", async () => {
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] and [[Bob]] tail";
		// Pre-pin so the record loop is all cache hits: no revision bump, so
		// the cache key stays stable across the drives below.
		getColor("Alice", plugin.settings, true);
		getColor("Bob", plugin.settings, true);
		const tree = linkTreeFor(docText);
		treeHolder.tree = tree;
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView(docText);
		const view = new ViewClass(fakeView); // cold cache: exactly one repair walk
		const repairSpy = vi.spyOn(pageRepair, "repairPageColors");
		expect(view.decorations.size).toBe(2);
		expect((view as unknown as { repairMapCache: { linkPositions: unknown[] } | null }).repairMapCache)
			.toMatchObject({ linkPositions: [{ from: 6, to: 15 }, { from: 20, to: 27 }] });

		// Scroll: viewportChanged rebuild → cache reused, no new repair walk,
		// and (equal output set) the decoration instance is kept.
		const first = view.decorations;
		driveUpdate(view, fakeView, { viewportChanged: true });
		expect(repairSpy).toHaveBeenCalledTimes(0); // spy installed after the cold build
		expect(view.decorations).toBe(first);

		// A key-affecting change (theme revision) invalidates and recomputes.
		plugin.bumpColorRevision();
		driveUpdate(view, fakeView, { viewportChanged: true });
		expect(repairSpy).toHaveBeenCalledTimes(1);
	});

	it("docChanged with an edit outside every link span keeps the cached colors and remaps positions", async () => {
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] and [[Bob]] tail";
		getColor("Alice", plugin.settings, true);
		getColor("Bob", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView(docText);
		const view = new ViewClass(fakeView);
		const repairSpy = vi.spyOn(pageRepair, "repairPageColors");
		const contentBefore = decodeDecorations(view.decorations);
		const cache = (view as unknown as {
			repairMapCache: {
				key: string;
				colors: Map<string, string>;
				linkPositions: Array<{ from: number; to: number }>;
			} | null;
		}).repairMapCache;
		expect(cache).not.toBeNull();
		const colorsBefore = cache!.colors;

		// Same-length edit of the trailing word, far from any link span —
		// non-intersecting doc change → colors kept, positions remapped (mapPos
		// identity for a length-neutral edit), cache re-keyed to the doc state.
		// The rebuilt decoration SET is a new instance (docChanged always
		// replaces) but with unchanged content.
		const docText2 = "Intro [[Alice]] and [[Bob]] text";
		const fakeView2 = makeFakeView(docText2);
		driveUpdate(view, fakeView2, {
			docChanged: true,
			transactions: [
				{
					changes: {
						iterChangedRanges: (cb) => cb(28, 32, 28, 32),
						mapPos: (pos) => pos,
					},
				},
			],
		});
		expect(repairSpy).not.toHaveBeenCalled();
		expect(view.decorations.size).toBe(contentBefore.length);
		expect(decodeDecorations(view.decorations)).toEqual(contentBefore);
		expect(cache!.colors).toBe(colorsBefore);
		expect(cache!.linkPositions).toEqual([
			{ from: 6, to: 15 },
			{ from: 20, to: 27 },
		]);

		// An edit INSIDE a link span intersects → full recompute over the full
		// doc target set.
		const docText3 = "Intro [[Alyssa]] and [[Bob]] text";
		treeHolder.tree = linkTreeFor(docText3);
		const fakeView3 = makeFakeView(docText3);
		driveUpdate(view, fakeView3, {
			docChanged: true,
			transactions: [
				{
					changes: {
						iterChangedRanges: (cb) => cb(7, 12, 7, 12),
						mapPos: (pos) => pos,
					},
				},
			],
		});
		expect(view.decorations.size).toBe(contentBefore.length);
		expect(decodeDecorations(view.decorations)).not.toEqual(contentBefore);
		expect(repairSpy).toHaveBeenCalledTimes(1);
		const cacheAfterRecompute = (view as unknown as {
			repairMapCache: { colors: Map<string, string> } | null;
		}).repairMapCache;
		expect(cacheAfterRecompute).not.toBe(cache);
		expect(cacheAfterRecompute!.colors.has("Alyssa")).toBe(true);
	});

	// --- partial (unclosed) link painting ---

	it("a partial (unclosed) link still paints, outside the cached map, without pinning caches", async () => {
		const { plugin } = await makeLoadedPlugin();
		// The regression: before the partial-paint path, an unclosed link got
		// ZERO decorations (the full-doc scan only holds completed targets).
		const docText = "Intro [[Ali and more words";
		treeHolder.tree = wikiTreeFor(docText, 6);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(docText));

		const decos = decodeDecorations(view.decorations);
		expect(decos.length).toBeGreaterThanOrEqual(1);
		expect(decos.some((d) => d.includes("consistent-link-target"))).toBe(true);
		// The partial color honors the same WCAG conform as the repair walk.
		const cursor = view.decorations.iter();
		while (cursor.value) {
			const style = (cursor.value as Decoration).spec.attributes?.style as string;
			const color = style.match(/color:(#\w+)/)?.[1] ?? "";
			expect(contrastRatio(color, pageRepair.THEME_BACKGROUNDS.dark)).toBeGreaterThanOrEqual(
				pageRepair.MIN_CONTRAST_RATIO,
			);
			cursor.next();
		}
		// Hash-palette direct assign: no cache entries pinned, and the cached
		// repair map stays completed-targets-only.
		expect(textColorMap.size).toBe(0);
		const cache = (view as unknown as {
			repairMapCache: { colors: Map<string, string> } | null;
		}).repairMapCache;
		expect(cache!.colors.size).toBe(0);
	});

	it("partial → complete transition: completed target enters the map, later builds hit the cache", async () => {
		const { plugin } = await makeLoadedPlugin();
		const partialDoc = "Intro [[Ali";
		treeHolder.tree = wikiTreeFor(partialDoc, 6);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(partialDoc));
		// Pre-pin so the completed build's record loop is a cache hit and the
		// repair key stays stable across the drives below.
		getColor("Ali", plugin.settings, true);
		const repairSpy = vi.spyOn(pageRepair, "repairPageColors");
		expect(repairSpy).toHaveBeenCalledTimes(0); // cold build ran before the spy

		// Keystroke: "]]" appended (doc 11 → 13) closes the link.
		const completeDoc = "Intro [[Ali]]";
		treeHolder.tree = linkTreeFor(completeDoc);
		driveUpdate(view, makeFakeView(completeDoc), {
			docChanged: true,
			transactions: [
				{
					changes: {
						iterChangedRanges: (cb) => cb(11, 11, 11, 13),
						mapPos: (pos) => pos,
					},
				},
			],
		});
		// The edit created a completed link the partial build's scan could not
		// know about → exactly one full recompute, and the partial→complete
		// transition leaves the cache key intact (no pin/bump from the partial).
		expect(repairSpy).toHaveBeenCalledTimes(1);
		const cache = (view as unknown as {
			repairMapCache: { colors: Map<string, string> } | null;
		}).repairMapCache;
		expect(cache!.colors.has("Ali")).toBe(true);
		expect(decodeDecorations(view.decorations).some((d) => d.includes("consistent-link-target"))).toBe(true);

		// The completed target now resolves via the cached map: flagless and
		// viewport-only rebuilds do not re-run the repair walk.
		const buildsAfterCompletion = repairSpy.mock.calls.length;
		driveUpdate(view, makeFakeView(completeDoc), { viewportChanged: true });
		driveUpdate(view, makeFakeView(completeDoc), { focusChanged: true });
		expect(repairSpy.mock.calls.length).toBe(buildsAfterCompletion);
		expect(decodeDecorations(view.decorations).some((d) => d.includes("consistent-link-target"))).toBe(true);
	});

	it("a visible partial link does not defeat the repair cache on length-preserving edits", async () => {
		const { plugin } = await makeLoadedPlugin();
		// One completed link (cached scan target) + one unclosed tail. Pre-fix,
		// the partial's per-node targets entered the subset guard, failed it on
		// every build (they are never in the cached map), and forced a full-doc
		// rescan per keystroke.
		const docText = "See [[Alice]] and [[Bo";
		getColor("Alice", plugin.settings, true); // pre-pin: stable repair key
		treeHolder.tree = wikiTreeFor(docText, 18);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(docText));
		const repairSpy = vi.spyOn(pageRepair, "repairPageColors");
		const cache = (view as unknown as {
			repairMapCache: { colors: Map<string, string> } | null;
		}).repairMapCache;
		expect(cache!.colors.has("Alice")).toBe(true);
		const colorsBefore = cache!.colors;

		// Length-preserving edit inside the partial's tail (o → x, same length):
		// the change intersects no cached link span, so the cache must be kept.
		const docText2 = "See [[Alice]] and [[Bx";
		treeHolder.tree = wikiTreeFor(docText2, 18);
		driveUpdate(view, makeFakeView(docText2), {
			docChanged: true,
			transactions: [
				{
					changes: {
						iterChangedRanges: (cb) => cb(21, 22, 21, 22),
						mapPos: (pos) => pos,
					},
				},
			],
		});
		expect(repairSpy).not.toHaveBeenCalled();
		expect((view as unknown as { repairMapCache: { colors: Map<string, string> } | null }).repairMapCache!.colors)
			.toBe(colorsBefore);
		// Both spans still painted: the completed one from the cached map, the
		// (re-typed) partial via the per-build path.
		const decos = decodeDecorations(view.decorations);
		expect(decos.some((d) => d.startsWith("6..11 ") && d.includes("consistent-link-target"))).toBe(true);
		expect(decos.some((d) => d.startsWith("20..22 ") && d.includes("consistent-link-target"))).toBe(true);
		expect(textColorMap.size).toBe(1); // only the pre-pinned Alice
	});

	// --- repair contrast gate (editor call site) ---

	it("editor repair colors stay WCAG-legible on the theme background", async () => {
		const { plugin } = await makeLoadedPlugin();
		const docText = "See [[Alice]] here";
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(docText));
		// Every decorated color stays WCAG-legible on the dark-note default.
		// (DecorationSet/RangeSet is not iterable — use its cursor.)
		const cursor = view.decorations.iter();
		while (cursor.value) {
			const style = (cursor.value as Decoration).spec.attributes?.style as string;
			const color = style.match(/color:(#\w+)/)?.[1] ?? "";
			expect(color).toMatch(/^#([0-9a-f]{6})$/i);
			expect(contrastRatio(color, pageRepair.THEME_BACKGROUNDS.dark)).toBeGreaterThanOrEqual(
				pageRepair.MIN_CONTRAST_RATIO,
			);
			cursor.next();
		}
	});

	// --- collectDocumentTargets ---

	it("collectDocumentTargets: order, dedupe, alias passthrough, embeds skipped", () => {
		const doc =
			"Start [[Alpha]] mid [[Beta|alias]] then [[Alpha]] again, ![[Gamma]] embed, [[|dropped]] pipe-only";
		expect(collectDocumentTargets(doc)).toEqual(["Alpha", "Beta"]);
		expect(collectDocumentTargets("")).toEqual([]);
		expect(collectDocumentTargets("no links")).toEqual([]);
		expect(collectDocumentTargets("[[]] empty")).toEqual([]);
	});

	// --- isPluginOnlyClassChange ---

	it("isPluginOnlyClassChange truth table", () => {
		// Plugin's own indicator writes (single glyph class swap, add, clear).
		expect(isPluginOnlyClassChange("internal-link", "internal-link lc-ind-f")).toBe(true);
		expect(isPluginOnlyClassChange("internal-link lc-ind-f", "internal-link lc-ind-m")).toBe(true);
		expect(isPluginOnlyClassChange("internal-link lc-ind-f", "internal-link")).toBe(true);
		expect(isPluginOnlyClassChange(null, "lc-ind-f")).toBe(true);
		expect(isPluginOnlyClassChange(null, "lc-ind-m")).toBe(true);
		// Same tokens (phantom mutation) counts as within the plugin-diff set.
		expect(isPluginOnlyClassChange("internal-link", "internal-link")).toBe(true);
		// Real renderer changes: any other token changed → must recolor.
		expect(isPluginOnlyClassChange("internal-link", "internal-link cm-underline")).toBe(false);
		expect(isPluginOnlyClassChange("internal-link", "")).toBe(false);
		expect(isPluginOnlyClassChange("internal-link lc-ind-f", "elsewhere lc-ind-f")).toBe(false);
		expect(isPluginOnlyClassChange("internal-link", "internal-link data-href")).toBe(false);
		// The unresolved-marker class is within the plugin-diff set too
		// (single add, combined with a glyph swap, stale clear).
		expect(isPluginOnlyClassChange("internal-link", `internal-link ${UNRESOLVED_CLASS}`)).toBe(true);
		expect(isPluginOnlyClassChange(`internal-link ${UNRESOLVED_CLASS}`, "internal-link")).toBe(true);
		expect(isPluginOnlyClassChange(null, UNRESOLVED_CLASS)).toBe(true);
		expect(
			isPluginOnlyClassChange(
				"internal-link lc-ind-f",
				`internal-link lc-ind-m ${UNRESOLVED_CLASS}`,
			),
		).toBe(true);
		expect(isPluginOnlyClassChange(`internal-link ${UNRESOLVED_CLASS}`, `internal-link ${INDICATOR_F_CLASS}`)).toBe(true);
	});

	// --- refreshViews split + backfill chain ---

	it("refreshIndicators avoids workspace reconfiguration and observer rebuilds", async () => {
		const { plugin, app } = await makeLoadedPlugin();
		const pluginAny = plugin as unknown as {
			recolorAllReadingViews: () => void;
			setupReadingViewObservers: () => void;
		};
		vi.spyOn(pluginAny, "recolorAllReadingViews").mockImplementation(() => {});
		const updateOptions = vi.fn();
		(app.workspace as unknown as { updateOptions: () => void }).updateOptions = updateOptions;
		const reobserve = vi.spyOn(pluginAny, "setupReadingViewObservers");

		await plugin.refreshIndicators();
		expect(updateOptions).not.toHaveBeenCalled();
		expect(reobserve).not.toHaveBeenCalled();
		// The routine still repaints reading view and dispatches into editors.
		expect(pluginAny.recolorAllReadingViews).toHaveBeenCalled();
	});

	it("forceViewUpdate keeps the full-flag behavior (settings/reroll paths unchanged)", async () => {
		const { plugin, app } = await makeLoadedPlugin();
		const pluginAny = plugin as unknown as {
			recolorAllReadingViews: () => void;
			setupReadingViewObservers: () => void;
		};
		const dispatch = vi.fn();
		const leaf = {
			view: Object.assign(new MarkdownView(), { editor: { cm: { dispatch } } }),
		};
		(app.workspace as unknown as {
			iterateAllLeaves: (cb: (l: unknown) => void) => void;
		}).iterateAllLeaves = (cb) => cb(leaf);
		vi.spyOn(pluginAny, "recolorAllReadingViews").mockImplementation(() => {});
		const updateOptions = vi.fn();
		(app.workspace as unknown as { updateOptions: () => void }).updateOptions = updateOptions;
		const reobserve = vi.spyOn(pluginAny, "setupReadingViewObservers");

		await plugin.forceViewUpdate();
		expect(updateOptions).toHaveBeenCalledTimes(1);
		expect(reobserve).toHaveBeenCalledTimes(1);
		expect(dispatch).toHaveBeenCalledWith({});
	});

	it("backfill wave cannot self-sustain: a no-data bump+drive keeps the decorations stable", async () => {
		const { plugin } = await makeLoadedPlugin();
		const docText = "See [[Char - Nara]] here";
		getColor("Char - Nara", plugin.settings, true); // pre-pin: stable cache key
		const tree = linkTreeFor(docText);
		treeHolder.tree = tree;
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = makeFakeView(docText);
		const adapter = plugin.indicatorAdapter!;
		// Stand-in resolve state: "" before the backfill lands, the glyph class
		// after (the adapter memo hit the adapter's own tests cover).
		let marker = "";
		vi.spyOn(adapter, "syncIndicatorClass").mockImplementation(() => marker);
		const view = new ViewClass(fakeView);
		const first = view.decorations;
		expect(first.size).toBeGreaterThan(0);

		// Wave 1: gender data landed → bump + refresh dispatch → rebuild with
		// the marker class (a REAL change, so decorations are replaced).
		bumpIndicatorRevision();
		marker = INDICATOR_F_CLASS;
		driveUpdate(view, fakeView, {});
		const afterWave1 = view.decorations;
		expect(afterWave1).not.toBe(first);
		expect(decodeDecorations(afterWave1).join("|")).toContain(INDICATOR_F_CLASS);

		// Wave 2: another bump with NO data change — rebuild runs, output is
		// identical, so decorations are NOT replaced again (the loop must
		// extinguish instead of repainting forever).
		bumpIndicatorRevision();
		driveUpdate(view, fakeView, {});
		expect(view.decorations).toBe(afterWave1);

		// And an update with no bump does not rebuild at all.
		const syncCalls = vi.mocked(adapter.syncIndicatorClass).mock.calls.length;
		driveUpdate(view, fakeView, {});
		expect(vi.mocked(adapter.syncIndicatorClass).mock.calls.length).toBe(syncCalls);
		expect(view.decorations).toBe(afterWave1);

		// Both glyph classes are within the plugin-only diff set (the observer
		// filter counterpart is tested above).
		expect(INDICATOR_F_CLASS).toBe("lc-ind-f");
		expect(INDICATOR_M_CLASS).toBe("lc-ind-m");
	});

	// --- deferred rebuild coalescing / churn / composing ---

	it("deferred rebuild: mismatch defers, then flush paints once", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);
		const buildSpy = vi.spyOn(
			view as unknown as { buildDecorations: (v: EditorView, u: unknown) => unknown },
			"buildDecorations",
		);

		bumpIndicatorRevision();
		plugin.bumpColorRevision();
		driveUpdate(view, fakeView, {});
		expect(manual.pending.size).toBe(1);

		const flushed = manual.flush();
		expect(flushed).toBe(1);
		expect(buildSpy).toHaveBeenCalled();
		expect((fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch).toHaveBeenCalledTimes(1);
	});

	it("deferred rebuild: weak traffic coalesces into one armed timer", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		bumpIndicatorRevision();
		plugin.bumpColorRevision();
		driveUpdate(view, fakeView, {});
		// Repeated weak (indicator-only) updates before flush must not re-arm.
		driveUpdate(view, fakeView, {});
		driveUpdate(view, fakeView, {});
		expect(manual.pending.size).toBe(1);
	});

	it("deferred rebuild: a sync (docChanged) rebuild cancels the pending deferral", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		bumpIndicatorRevision();
		plugin.bumpColorRevision();
		driveUpdate(view, fakeView, {});
		expect(manual.pending.size).toBe(1);

		// A docChanged update supersedes: cancels the timer and builds sync.
		const docText2 = "Intro [[Bobby]] tail";
		treeHolder.tree = linkTreeFor(docText2);
		driveUpdate(view, fakeView, { docChanged: true });

		const flushed = manual.flush();
		expect(flushed).toBe(0);
		expect(
			(fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch,
		).not.toHaveBeenCalled();
	});

	it("deferred rebuild: composing at fire time reschedules, then fires when clear", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: true,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		bumpIndicatorRevision();
		plugin.bumpColorRevision();
		driveUpdate(view, fakeView, {});
		expect(manual.pending.size).toBe(1);

		// Fire while composing: rescheduled, no dispatch.
		manual.flush();
		expect(
			(fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch,
		).not.toHaveBeenCalled();
		expect(manual.pending.size).toBe(1);

		// Clear composing; next flush fires and dispatches.
		fakeView.composing = false;
		manual.flush();
		expect(
			(fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch,
		).toHaveBeenCalledTimes(1);
	});

	it("mobile scroll-idle wake: clear+re-arm on each viewport change coalesces", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, true);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		driveUpdate(view, fakeView, { viewportChanged: true });
		expect(manual.pending.size).toBe(1);

		driveUpdate(view, fakeView, { viewportChanged: true });
		expect(manual.pending.size).toBe(2);
		const dispatch = (fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch;
		manual.flush();
		expect(dispatch).toHaveBeenCalledTimes(1);
	});

	it("desktop-arms: a viewportChanged update arms one timer on desktop", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);
		driveUpdate(view, fakeView, { viewportChanged: true });
		expect(manual.pending.size).toBe(1);
	});

	it("one settle-burst: exactly 3 dispatches total then zero further", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, true);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		driveUpdate(view, fakeView, { viewportChanged: true });
		const dispatch = (fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch;
		for (let i = 0; i < 8; i++) {
			manual.flush();
		}
		expect(dispatch).toHaveBeenCalledTimes(3);

		manual.flush();
		expect(manual.pending.size).toBe(0);
		expect(dispatch).toHaveBeenCalledTimes(3);
	});

	it("co-flagged docChanged+viewportChanged update never re-arms", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, true);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		driveUpdate(view, fakeView, { viewportChanged: true });
		const dispatch = (fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch;
		manual.flush(); // exactly one dispatch
		expect(dispatch).toHaveBeenCalledTimes(1);

		driveUpdate(view, fakeView, { docChanged: true, viewportChanged: true });
		for (let i = 0; i < 8; i++) {
			manual.flush();
		}
		expect(dispatch).toHaveBeenCalledTimes(1);
	});

	it("docChanged mid-chain cancels (0 further dispatches)", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, true);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		driveUpdate(view, fakeView, { viewportChanged: true });
		manual.flush(); // first nudge fires
		const dispatch = (fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch;
		const afterFirst = dispatch.mock.calls.length;

		driveUpdate(view, fakeView, { docChanged: true });
		for (let i = 0; i < 8; i++) {
			manual.flush();
		}
		expect(dispatch).toHaveBeenCalledTimes(afterFirst);

		// Also verify cancel before any fire yields zero.
		const manual2 = manualTimerWindow();
		vi.stubGlobal("window", manual2);
		const { plugin: plugin2 } = await makeLoadedPlugin();
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass2 = createLinkColorViewClass(plugin2, true);
		const fakeView2 = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view2 = new ViewClass2(fakeView2);
		driveUpdate(view2, fakeView2, { viewportChanged: true });
		driveUpdate(view2, fakeView2, { docChanged: true });
		const dispatch2 = (fakeView2 as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch;
		for (let i = 0; i < 8; i++) {
			manual2.flush();
		}
		expect(dispatch2).toHaveBeenCalledTimes(0);
	});

	it("echo suppression still suppresses an immediate re-arm after a nudge", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		getColor("Alice", plugin.settings, true);
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, true);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		driveUpdate(view, fakeView, { viewportChanged: true });
		manual.flush(); // first nudge fires and rearms retry timer

		const pendingBefore = manual.pending.size;
		driveUpdate(view, fakeView, { viewportChanged: true }); // echo-ish immediate re-arm attempt
		expect(manual.pending.size).toBe(pendingBefore);
	});

	it("composing drop + post-scroll re-arm consistent", async () => {
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		const { plugin } = await makeLoadedPlugin();
		const docText = "Intro [[Alice]] tail";
		treeHolder.tree = linkTreeFor(docText);
		const ViewClass = createLinkColorViewClass(plugin, true);
		const fakeView = Object.assign(makeFakeView(docText), {
			dom: { isConnected: true },
			composing: true,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);

		driveUpdate(view, fakeView, { viewportChanged: true });
		expect(manual.pending.size).toBe(1);
		manual.flush();
		const dispatch = (fakeView as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch;
		expect(dispatch).not.toHaveBeenCalled();
		expect((view as unknown as { scrollWakeTimer: number | null }).scrollWakeTimer).toBeNull();
		expect(manual.pending.size).toBe(0);

		(fakeView as unknown as { composing: boolean }).composing = false;
		driveUpdate(view, fakeView, { viewportChanged: true });
		expect(manual.pending.size).toBe(1);
	});

	// --- missing-note (unresolved link) separation ---

	/** Fire the metadataCache "resolved" handler the adapter registered (flips its cold-start gate). */
	function makeResolutionReady(app: ReturnType<typeof makeApp>): void {
		const handlers = (app as unknown as {
			_handlers: Map<string, Handler[]>;
		})._handlers;
		const resolved = handlers.get("resolved")?.[0];
		expect(resolved).toBeDefined();
		resolved!();
	}

	it("plain 'muted' mutes WITHOUT marker class; partials stay vivid and unclassed", async () => {
		const { plugin } = await makeLoadedPlugin();
		clearPageColors(); // recorded-vs-painted assertions need a clean registry
		const docText = "See [[Alice]] and [[Bo";
		treeHolder.tree = wikiTreeFor(docText, 18);
		// Cold start: before "resolved" fires, verdicts are unknown → vivid.
		const ViewClass = createLinkColorViewClass(plugin, false);
		const fakeView = Object.assign(makeFakeView(docText, "note.md"), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		const view = new ViewClass(fakeView);
		const spansOf = (set: DecorationSet) => {
			const out: Array<{ from: number; to: number; cls: string; color: string }> = [];
			const cursor = set.iter();
			while (cursor.value) {
				out.push({
					from: cursor.from,
					to: cursor.to,
					cls: ((cursor.value as Decoration).spec.class as string) ?? "",
					color: (((cursor.value as Decoration).spec.attributes?.style as string) ?? "")
						.match(/color:(#\w+)/)?.[1] ?? "",
				});
				cursor.next();
			}
			return out;
		};
		const cold = spansOf(view.decorations);
		expect(cold.every((span) => !span.cls.includes(UNRESOLVED_CLASS))).toBe(true);

		// Index ready, resolver finds nothing → Alice unresolved, "Bo" partial.
		makeResolutionReady(plugin.app as ReturnType<typeof makeApp>);
		// Resolution revision change rides the SAME deferred-rebuild path as
		// indicator bumps: rebuild is deferred, not synchronous.
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		bumpResolutionRevision();
		driveUpdate(view, fakeView, {});
		expect(manual.pending.size).toBe(1);
		manual.flush();

		// Muted paint for the completed unresolved target — plain 'muted' is
		// desaturation ONLY, so no marker class; vivid for the partial.
		const warm = spansOf(view.decorations);
		const alice = warm.find((span) => span.from === 6 && span.to === 11);
		expect(alice).toBeDefined();
		expect(alice!.cls).not.toContain(UNRESOLVED_CLASS);
		const expectedMuted = muteColor(
			getColor("Alice", plugin.settings, true, false),
			plugin.settings.unresolvedMuteStrength / 100,
			true,
			plugin.settings,
		);
		expect(alice!.color.toLowerCase()).toBe(expectedMuted.toLowerCase());
		// The page registry must hold ON-SCREEN colors: Alice recorded muted
		// (exactly what painted; registry keys are lowercased). The partial
		// "[[Bo" never enters the full-doc scan, so it is not recorded.
		const recorded = getPageColorMap("note.md");
		expect(recorded.get("alice")?.toLowerCase()).toBe(expectedMuted.toLowerCase());
		expect(recorded.has("bo")).toBe(false);
		const partial = warm.find((span) => span.from === 20 && span.to === 22);
		expect(partial).toBeDefined();
		expect(partial!.cls).not.toContain(UNRESOLVED_CLASS);
		expect(partial!.color.toLowerCase()).not.toBe(expectedMuted.toLowerCase());
		// The partial's vivid color still honors the WCAG conform.
		expect(contrastRatio(partial!.color, pageRepair.THEME_BACKGROUNDS.dark))
			.toBeGreaterThanOrEqual(pageRepair.MIN_CONTRAST_RATIO);
	});

	it("'muted+marked' mutes AND marks the completed target's spans", async () => {
		const { plugin } = await makeLoadedPlugin({ unresolvedStyle: "muted+marked" });
		const docText = "See [[Alice]] here";
		treeHolder.tree = linkTreeFor(docText);
		makeResolutionReady(plugin.app as ReturnType<typeof makeApp>);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(docText, "note.md"));
		const spans: Array<{ cls: string; color: string }> = [];
		const cursor = view.decorations.iter();
		while (cursor.value) {
			spans.push({
				cls: ((cursor.value as Decoration).spec.class as string) ?? "",
				color: (((cursor.value as Decoration).spec.attributes?.style as string) ?? "")
					.match(/color:(#\w+)/)?.[1] ?? "",
			});
			cursor.next();
		}
		const target = spans.find((span) => span.cls.includes("consistent-link-target"));
		expect(target).toBeDefined();
		expect(target!.cls).toContain(UNRESOLVED_CLASS);
		const expectedMuted = muteColor(
			getColor("Alice", plugin.settings, true, false),
			plugin.settings.unresolvedMuteStrength / 100,
			true,
			plugin.settings,
		);
		expect(target!.color.toLowerCase()).toBe(expectedMuted.toLowerCase());
		// The registry holds the on-screen (muted) color for this style too.
		expect(getPageColorMap("note.md").get("alice")?.toLowerCase()).toBe(
			expectedMuted.toLowerCase(),
		);
	});

	it("unresolvedStyle 'native' emits no mark for unresolved targets", async () => {
		const { plugin } = await makeLoadedPlugin({
			unresolvedStyle: "native",
		});
		clearPageColors(); // recorded-vs-painted assertions need a clean registry
		const docText = "See [[Alice]] here";
		treeHolder.tree = linkTreeFor(docText);
		makeResolutionReady(plugin.app as ReturnType<typeof makeApp>);
		bumpResolutionRevision();
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(docText, "note.md"));
		const decos = decodeDecorations(view.decorations);
		// No decoration at all for the unresolved span: Obsidian's own
		// unresolved styling shows through untouched.
		expect(decos.every((d) => !d.includes(UNRESOLVED_CLASS))).toBe(true);
		expect(decos.some((d) => d.startsWith("6..11 "))).toBe(false);
		// 'native' paints nothing of ours, so the registry keeps the vivid
		// base for Alice (pre-feature behavior for unresolved targets;
		// registry keys are lowercased).
		const vivid = getColor("Alice", plugin.settings, true, false);
		expect(getPageColorMap("note.md").get("alice")?.toLowerCase()).toBe(
			vivid.toLowerCase(),
		);
	});

	it("created targets snap back to vivid and lose the marker after re-resolve", async () => {
		const { plugin, app } = await makeLoadedPlugin({
			unresolvedStyle: "muted+marked",
		});
		const docText = "See [[Alice]] here";
		treeHolder.tree = linkTreeFor(docText);
		makeResolutionReady(plugin.app as ReturnType<typeof makeApp>);
		const ViewClass = createLinkColorViewClass(plugin, false);
		const view = new ViewClass(makeFakeView(docText, "note.md"));
		expect(
			decodeDecorations(view.decorations).some((d) => d.includes(UNRESOLVED_CLASS)),
		).toBe(true);

		// The note comes into existence: point the resolver at a real dest and
		// bump the revision the way the adapter's (debounced) invalidation does;
		// its event pipeline is covered by the adapter's own tests.
		(
			app.metadataCache as unknown as {
				getFirstLinkpathDest: () => { path: string };
			}
		).getFirstLinkpathDest = () => ({ path: "Alice.md" });
		const fakeView = Object.assign(makeFakeView(docText, "note.md"), {
			dom: { isConnected: true },
			composing: false,
			dispatch: vi.fn(),
		}) as unknown as EditorView;
		// The adapter's debounced invalidation = wholesale memo clear + bump
		// (+ debounced repaint dispatch); replay that signal here.
		plugin.linkResolutionAdapter!.resetState();
		bumpResolutionRevision();
		const manual = manualTimerWindow();
		vi.stubGlobal("window", manual);
		driveUpdate(view, fakeView, {});
		manual.flush(); // deferred rebuild fires against the resolved index
		expect(
			decodeDecorations(view.decorations).some((d) => d.includes(UNRESOLVED_CLASS)),
		).toBe(false);
		// The color snapped back to the vivid base (unmuted, in the repair walk).
		const span = view.decorations.iter();
		let paintedColor = "";
		while (span.value) {
			if (((span.value as Decoration).spec.class as string)?.includes("consistent-link-target")) {
				paintedColor =
					(((span.value as Decoration).spec.attributes?.style as string) ?? "")
						.match(/color:(#\w+)/)?.[1] ?? "";
				break;
			}
			span.next();
		}
		expect(paintedColor.toLowerCase()).toBe(
			getColor("Alice", plugin.settings, true, false).toLowerCase(),
		);
	});

});
