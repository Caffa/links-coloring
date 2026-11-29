/**
 * Performance benchmark for the plugin-level color primitive API
 * (Phase 1 of the link-colorer ↔ various-complements color-match plan).
 *
 * NOT part of the default `npm test` run — vitest.config.ts excludes
 * *.bench.test.ts; run it explicitly with:
 *
 *   NODE_OPTIONS="--expose-gc" npx vitest run --config vitest.bench.config.ts
 *
 * Measures, across 100 distinct link texts:
 * - warm path: getColorForLinkText on texts pinned in the LRU caches via the
 *   same getColor(shouldCache=true) precompute path that plugin-api.test.ts
 *   uses for cache-hit equality. Reports µs/call p50/p95.
 * - cold path: prediction path (texts never pinned, caches empty), reporting
 *   µs/call p50/p95 and verifying the zero-write contract afterwards (both
 *   LRU maps and the usage map still hold 0 entries).
 * - memory: heap cost per entry of the LRU color-cache pair and of a plain
 *   text→color Map (~2000 entries), via isolated construction and
 *   process.memoryUsage().heapUsed deltas (same method as various-complements'
 *   research/performance-measurement-2026-10-28.md, which also requires
 *   node --expose-gc).
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LinkColorPlugin from "../src/main";
import { buildCacheKey } from "../src/color-utils";
import { buildTargetColorMap } from "../src/public-api";
import {
	colorUsageMap,
	getColor,
	linkPaletteIndexMap,
	resetDarkModeRevision,
	textColorMap,
} from "../src/color-core";
import { LRUCache } from "../src/lru-cache";
import { DEFAULT_SETTINGS } from "../src/settings-data";

const MANIFEST = JSON.parse(
	readFileSync(new URL("../manifest.json", import.meta.url), "utf8"),
) as { id: string; version: string };

type Handler = (...args: unknown[]) => void | Promise<void>;

/** App mock with the same handler-capture mechanics as plugin-api.test.ts. */
function makeApp() {
	const handlers = new Map<string, Handler[]>();
	return {
		isMobile: false,
		vault: {
			getMarkdownFiles: () => [] as unknown[],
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

/** Construct a real plugin and run onload (mirrors plugin-api.test.ts). */
async function makeLoadedPlugin() {
	const plugin = new LinkColorPlugin(makeApp() as unknown as object, MANIFEST);
	(plugin as unknown as { loadData: () => Promise<unknown> }).loadData = () =>
		Promise.resolve(undefined);
	await plugin.onload();
	return plugin;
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

const BASE_NAMES = [
	"Alice", "Bob", "Catherine", "Derek", "Eleanor", "Fiona", "Garrick",
	"Hansel", "Isolde", "Jasmine", "Kael", "Luna", "Miriam", "Nova", "Orin",
	"Perrin", "Quinn", "Rowan", "Silas", "Talia",
] as const;

/**
 * Deterministic, realistic suggestion-candidate titles (no PREFIX_SEPARATORS
 * substrings, so cleaned cache keys stay 1:1 with the titles themselves).
 */
function makeTitles(n: number, label: string): string[] {
	const texts: string[] = [];
	for (let i = 0; i < n; i++) {
		const base = BASE_NAMES[i % BASE_NAMES.length]!;
		const cycle = Math.floor(i / BASE_NAMES.length);
		texts.push(cycle === 0 ? `${base} ${label}` : `${base} ${label} Book ${cycle + 1}`);
	}
	// Guard the 1:1 cleaned-key assumption the measurements rely on.
	expect(new Set(texts.map((t) => t.trim().toLowerCase())).size).toBe(n);
	return texts;
}

const WARM_TEXTS = makeTitles(100, "Note");
const COLD_TEXTS = makeTitles(100, "Field");
const WARMUP_TEXTS = makeTitles(50, "Draft");
const PROBE_TEXTS = makeTitles(100, "Ridge");

const WARMUP_CALLS = 2000;
const MEASURED_CALLS = 10_000;
// Direct buildTargetColorMap() samples for the rebuild-cost reference.
const REBUILD_SAMPLES = 50;

interface TimingStats {
	p50Us: number;
	p95Us: number;
	p99Us: number;
	meanUs: number;
	uninstrumentedMeanUs: number;
}

function percentile(sorted: number[], p: number): number {
	const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx]!;
}

/**
 * JIT-warm the call path, then sample MEASURED_CALLS calls with a per-call
 * timer (distribution) plus one unbroken uninstrumented pass (overhead-free
 * mean). Returns per-call stats in microseconds.
 */
function timeCalls(
	plugin: LinkColorPlugin,
	texts: readonly string[],
	label: string,
): TimingStats {
	const sampled = new Float64Array(MEASURED_CALLS);
	// JIT warmup (also stabilizes the module state under measurement).
	for (let i = 0; i < WARMUP_CALLS; i++) {
		plugin.getColorForLinkText(texts[i % texts.length]!);
	}
	// Instrumented pass: per-call distribution.
	for (let i = 0; i < MEASURED_CALLS; i++) {
		const t0 = performance.now();
		plugin.getColorForLinkText(texts[i % texts.length]!);
		sampled[i] = (performance.now() - t0) * 1000;
	}
	// Uninstrumented pass: exact mean without per-call timer overhead.
	const t0 = performance.now();
	for (let i = 0; i < MEASURED_CALLS; i++) {
		plugin.getColorForLinkText(texts[i % texts.length]!);
	}
	const uninstrumentedMeanUs = ((performance.now() - t0) * 1000) / MEASURED_CALLS;

	const sorted = Array.from(sampled).sort((a, b) => a - b);
	const stats: TimingStats = {
		p50Us: percentile(sorted, 50),
		p95Us: percentile(sorted, 95),
		p99Us: percentile(sorted, 99),
		meanUs: sorted.reduce((sum, v) => sum + v, 0) / sorted.length,
		uninstrumentedMeanUs,
	};
	console.log(
		`[bench] ${label}: p50=${stats.p50Us.toFixed(3)}µs p95=${stats.p95Us.toFixed(3)}µs ` +
		`p99=${stats.p99Us.toFixed(3)}µs mean=${stats.meanUs.toFixed(3)}µs ` +
		`uninstrumentedMean=${stats.uninstrumentedMeanUs.toFixed(3)}µs (n=${MEASURED_CALLS})`,
	);
	return stats;
}

const hasGc = typeof (globalThis as { gc?: () => void }).gc === "function";

/**
 * Heap cost per entry, measured as a heapUsed delta around an isolated
 * construction. GC jitter inflates/deflates any single probe, so run
 * `probes` probes and report the median plus the observed range. Returns
 * null when --expose-gc is absent.
 */
function measureEntryBytes(
	allocate: () => unknown,
	entryCount: number,
	probes = 5,
): { medianBytesPerEntry: number; minBytesPerEntry: number; maxBytesPerEntry: number } | null {
	const gcFn = (globalThis as { gc?: () => void }).gc;
	if (!gcFn) return null;
	const deltas: number[] = [];
	let retained: unknown;
	for (let p = 0; p < probes; p++) {
		gcFn();
		const before = process.memoryUsage().heapUsed;
		retained = allocate();
		const after = process.memoryUsage().heapUsed;
		deltas.push((after - before) / entryCount);
	}
	expect(retained).toBeDefined(); // keep the allocation observable
	const sorted = [...deltas].sort((a, b) => a - b);
	return {
		medianBytesPerEntry: sorted[Math.floor(sorted.length / 2)]!,
		minBytesPerEntry: Math.min(...deltas),
		maxBytesPerEntry: Math.max(...deltas),
	};
}

describe("public API cost benchmark", () => {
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

	it("warm path: getColorForLinkText on pinned texts (cache hits)", async () => {
		const plugin = await makeLoadedPlugin();
		const settings = plugin.settings;

		// Precompute the way the repo pins colors: the rendering path with
		// its default shouldCache=true (same as plugin-api.test.ts equality
		// tests), which populates both LRU maps.
		for (const text of WARM_TEXTS) getColor(text, settings, true);
		expect(textColorMap.size).toBe(WARM_TEXTS.length);
		expect(linkPaletteIndexMap.size).toBe(WARM_TEXTS.length);

		// Every measured call must hit the cache (exact pinned color), or the
		// numbers below describe the wrong path.
		for (const text of WARM_TEXTS) {
			expect(plugin.getColorForLinkText(text)).toBe(getColor(text, settings, true));
		}
		expect(textColorMap.size).toBe(WARM_TEXTS.length);

		const stats = timeCalls(plugin, WARM_TEXTS, "warm cache-hit");
		expect(Number.isFinite(stats.p50Us)).toBe(true);
		expect(stats.p50Us).toBeGreaterThan(0);
	});

	it("cold path: prediction path keeps the zero-write contract", async () => {
		const plugin = await makeLoadedPlugin();

		// Caches must be empty before the measurement, and stay empty after
		// warmup + measurement (zero-write contract).
		const assertZeroWrite = () => {
			expect(textColorMap.size).toBe(0);
			expect(linkPaletteIndexMap.size).toBe(0);
			expect(colorUsageMap.size).toBe(0);
		};
		assertZeroWrite();

		// Warmup on separate texts so the JIT is steady-state, as it would be
		// for a peer plugin's keystroke path.
		for (let i = 0; i < WARMUP_CALLS; i++) {
			plugin.getColorForLinkText(WARMUP_TEXTS[i % WARMUP_TEXTS.length]!);
		}
		assertZeroWrite();

		const stats = timeCalls(plugin, COLD_TEXTS, "cold prediction");
		assertZeroWrite();

		// Sanity: deterministic prediction across repeats.
		expect(plugin.getColorForLinkText(COLD_TEXTS[0]!))
			.toBe(plugin.getColorForLinkText(COLD_TEXTS[0]!));
		expect(stats.p50Us).toBeGreaterThan(0);

		// Informational (after the contract check): divergence between the
		// uncached prediction and the color the rendering path would pin via
		// load balancing once the link is actually colored.
		let divergent = 0;
		for (const text of PROBE_TEXTS) {
			const predicted = plugin.getColorForLinkText(text);
			const rendered = getColor(text, plugin.settings, true);
			if (predicted !== rendered) divergent++;
		}
		console.log(`[bench] prediction vs later rendered color diverged for ${divergent}/${PROBE_TEXTS.length} probe texts`);
		// No zero-write assert here: the probe deliberately pins colors via the
		// writing rendering path; the contract was asserted right above.
	});

	it("target color map: memoized repeated calls vs rebuild at a 2000-entry cache", async () => {
		const plugin = await makeLoadedPlugin();
		const settings = plugin.settings;

		// Fill the color caches to the small-tier LRU cap with complete
		// entries (getColor with its default shouldCache=true pins both maps).
		const texts = makeTitles(2000, "Memo");
		for (const text of texts) getColor(text, settings, true);
		expect(textColorMap.size).toBe(2000);
		expect(linkPaletteIndexMap.size).toBe(2000);

		// First call after build: the rebuilt-once cost (memo starts empty).
		let t0 = performance.now();
		const memo = plugin.getTargetColorMap();
		const firstBuildMs = performance.now() - t0;
		expect(memo.size).toBe(2000);

		// Rebuild-equivalent cost: direct buildTargetColorMap() runs the full
		// O(cache) build the memo replaces — what the pre-memo per-call
		// behavior cost at this cache size.
		const rebuildSamplesMs: number[] = [];
		for (let i = 0; i < REBUILD_SAMPLES; i++) {
			t0 = performance.now();
			buildTargetColorMap();
			rebuildSamplesMs.push(performance.now() - t0);
		}
		const rebuildSorted = [...rebuildSamplesMs].sort((a, b) => a - b);
		const rebuildMedianMs = percentile(rebuildSorted, 50);

		// Memo-hit cost: repeated getTargetColorMap calls at constant revision.
		for (let i = 0; i < WARMUP_CALLS; i++) plugin.getTargetColorMap();
		const sampled = new Float64Array(MEASURED_CALLS);
		for (let i = 0; i < MEASURED_CALLS; i++) {
			t0 = performance.now();
			plugin.getTargetColorMap();
			sampled[i] = (performance.now() - t0) * 1000;
		}
		t0 = performance.now();
		for (let i = 0; i < MEASURED_CALLS; i++) plugin.getTargetColorMap();
		const uninstrumentedMeanUs = ((performance.now() - t0) * 1000) / MEASURED_CALLS;

		const sorted = Array.from(sampled).sort((a, b) => a - b);
		const p50Us = percentile(sorted, 50);
		const p95Us = percentile(sorted, 95);
		console.log(
			`[bench] target color map @2000-entry cache: rebuilt-once=${firstBuildMs.toFixed(2)}ms ` +
			`(direct rebuild median ${rebuildMedianMs.toFixed(2)}ms over ${REBUILD_SAMPLES} samples); ` +
			`memo hit p50=${p50Us.toFixed(3)}µs p95=${p95Us.toFixed(3)}µs ` +
			`uninstrumentedMean=${uninstrumentedMeanUs.toFixed(3)}µs (n=${MEASURED_CALLS})`,
		);

		// Memoization sanity: constant revision returns the same instance, and
		// the hit cost stays far below the O(cache) rebuild it replaces.
		expect(plugin.getTargetColorMap()).toBe(memo);
		expect(p50Us).toBeGreaterThan(0);
		expect(p50Us).toBeLessThan(5);
	});

	it.skipIf(!hasGc)("memory: heap cost per entry of the color caches", async () => {
		// Cleaned link texts are built during setup (before any baseline), so
		// their bytes are not counted; everything an entry retains at runtime
		// (cache-key string, map slot) is built inside each probe.
		const cleaned = makeTitles(4000, "Note").map((t) => t.trim().toLowerCase());
		const hex = "#a1b2c3";
		const rangeKey = `${DEFAULT_SETTINGS.darkSaturationMin}-${DEFAULT_SETTINGS.darkSaturationMax}-${DEFAULT_SETTINGS.darkLightnessMin}-${DEFAULT_SETTINGS.darkLightnessMax}`;

		// The exact key lookupCachedColor builds and the caches retain.
		const makeCacheKey = (i: number) =>
			buildCacheKey(DEFAULT_SETTINGS.palette, true, 0, DEFAULT_SETTINGS.customSeed, rangeKey, DEFAULT_SETTINGS.hashMode, cleaned[i]!);

		const colorCacheProbe = measureEntryBytes(() => {
			const cache = new LRUCache<string, string>({ maxSize: 2000 });
			for (let i = 0; i < 2000; i++) cache.set(makeCacheKey(i), hex);
			expect(cache.size).toBe(2000);
			return cache;
		}, 2000);
		const paletteIndexProbe = measureEntryBytes(() => {
			const cache = new LRUCache<string, number>({ maxSize: 2000 });
			for (let i = 0; i < 2000; i++) cache.set(makeCacheKey(i), 7);
			expect(cache.size).toBe(2000);
			return cache;
		}, 2000);
		// The text→color map peers build via getTargetColorMap: keys are fresh
		// cleaned-text strings (allocated here, like buildTargetColorMap does).
		const plainMapFreshKeys = measureEntryBytes(() => {
			const map = new Map<string, string>();
			for (let i = 0; i < 2000; i++) map.set(cleaned[2000 + i]! + " alias", hex);
			expect(map.size).toBe(2000);
			return map;
		}, 2000);
		// Marginal-cost variant: candidate texts already exist in the peer's
		// pipeline, so prebuilt keys are counted as free.
		const plainMapPrebuiltKeys = measureEntryBytes(() => {
			const map = new Map<string, string>();
			for (let i = 0; i < 2000; i++) map.set(cleaned[i]!, hex);
			expect(map.size).toBe(2000);
			return map;
		}, 2000);

		const fmt = (
			probe: {
				medianBytesPerEntry: number;
				minBytesPerEntry: number;
				maxBytesPerEntry: number;
			} | null,
		) =>
			probe === null
				? "unavailable"
				: `${probe.medianBytesPerEntry.toFixed(0)} B/entry (range ${probe.minBytesPerEntry.toFixed(0)}–${probe.maxBytesPerEntry.toFixed(0)}, 5 probes)`;
		console.log(
			`[bench] textColorMap LRU<string,string> incl. cache-key strings (2000 entries): ${fmt(colorCacheProbe)}\n` +
			`[bench] linkPaletteIndexMap LRU<string,number> incl. cache-key strings (2000 entries): ${fmt(paletteIndexProbe)}\n` +
			`[bench] plain Map<string,string> text→color, fresh keys (2000 entries): ${fmt(plainMapFreshKeys)}\n` +
			`[bench] plain Map<string,string> text→color, preexisting keys (2000 entries): ${fmt(plainMapPrebuiltKeys)}`,
		);
		expect(colorCacheProbe).not.toBeNull();
		expect(paletteIndexProbe).not.toBeNull();
		expect(plainMapFreshKeys).not.toBeNull();
		expect(plainMapPrebuiltKeys).not.toBeNull();
	});
});
