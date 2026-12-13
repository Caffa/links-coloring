/**
 * Stable public API for other Obsidian plugins.
 *
 * Reads are side-effect free: cache hits and cache-miss predictions both
 * return the WCAG-conformed base color — matching the on-screen color except
 * when per-page ΔE00 collision repair shifts a colliding link locally on a
 * given page. Misses are computed deterministically from the text hash (what
 * Live Preview will paint first) without touching caches, usage stats, or
 * collision stats. The optional display-color methods consult the page-color
 * registry (page-color-registry.ts) to return the EXACT color painted on a
 * page, repair shifts included; they are pure reads as well.
 */

import { extractLinkTextFromCacheKey } from "./collision-stats";
import {
	computeColorWithoutCaching,
	computeRandomColorWithoutCaching,
	linkPaletteIndexMap,
	lookupCachedColor,
	textColorMap,
} from "./color-core";
import { stripPrefix } from "./color-utils";
import {
	basenameWithoutMd,
	getPageColorMap,
	lookupPageColor,
} from "./page-color-registry";
import { type LinkColorSettings } from "./settings-data";

/**
 * Local mirror of shared-core/types.ts. The shared copy lives in another
 * repository and is not importable from this plugin's build; defining it
 * locally is explicitly allowed by the color-match plan.
 *
 * Contract version of this plugin's peer-facing API. Bump only on breaking
 * changes to the plugin-level surface (getColorForLinkText, getVersion,
 * getTargetColorMap, getColorRevision).
 */
export const LINK_COLORER_API_VERSION = 1;

/**
 * Which implementation is talking: the contract `api` revision this plugin
 * implements, plus the provider's informational manifest version. Consumers
 * must gate on `api`, never on a parsed semver of `plugin`.
 */
export interface LinkCoreVersion {
	/** Contract version; consumers compare against their supported range. */
	api: number;
	/** Provider manifest version, informational only. */
	plugin: string;
}

/** Minimal plugin shape the API needs; keeps this module free of main.ts. */
interface LinkColorPluginLike {
	settings: LinkColorSettings;
	app: {
		workspace: {
			on: (name: string, callback: (...args: unknown[]) => void | Promise<void>) => unknown;
			offref: (eventRef: unknown) => void;
			trigger: (name: string, payload: unknown) => void;
			/** Optional so existing test mocks without it keep compiling. */
			getActiveFile?: () => { path: string } | null;
		};
	};
	registerEvent: (eventRef: unknown) => void;
	/** Optional so existing test mocks without it keep compiling. */
	getColorRevision?: () => number;
}

/** Options for the optional display-color lookup. */
export interface LinkColorDisplayOptions {
	/**
	 * Page whose recorded display colors should be consulted. `undefined`
	 * resolves to the workspace's active file; `null` skips the registry
	 * entirely (cache/cachedOnly semantics only).
	 */
	sourcePath?: string | null;
	/**
	 * When true the lookup never falls through to a deterministic prediction:
	 * a total miss returns null instead of computing an uncached color.
	 */
	cachedOnly?: boolean;
}

export interface LinkColorerApi {
	/** API version. Bumps only on breaking changes. */
	version: 1;

	/** True once the host plugin has finished loading settings. */
	isReady(): boolean;

	/**
	 * Return the hex color (#rrggbb) for this link text.
	 *
	 * Both cache hits and cache-miss predictions return the WCAG-conformed
	 * base color — matching the on-screen color except when per-page ΔE00
	 * collision repair shifts a colliding link locally on a given page. On a
	 * cache miss, the color is computed deterministically from the text hash
	 * (`hash % paletteSize`, no load balancing or usage dependency), matching
	 * what Live Preview will paint first. API calls never mutate caches,
	 * usage stats, or collision statistics.
	 *
	 * Returns null for empty/whitespace input, missing settings, or any
	 * unexpected failure.
	 */
	getColorForLink(text: string): string | null;

	/**
	 * Return the exact color the link is painted with on a page, per-page
	 * collision repair included.
	 *
	 * Lookup order: the page-color registry recorded from the full-page paint
	 * passes (exact target → basename → prefix-stripped cleaned probes), then
	 * the cached WCAG base color, then — unless `options.cachedOnly` — the
	 * deterministic uncached prediction identical to getColorForLink's miss
	 * path. `options.sourcePath` picks the page (undefined = the workspace's
	 * active file, null = skip the registry). Pure read: never mutates caches,
	 * usage stats, or collision statistics.
	 *
	 * Returns null for empty/whitespace input, missing settings, disposed
	 * state, or a total miss with cachedOnly. Never throws.
	 *
	 * Optional (additive in API v1): consumers probe with
	 * `api.getDisplayColorForLink?.(...)`.
	 */
	getDisplayColorForLink?(text: string, options?: LinkColorDisplayOptions): string | null;

	/**
	 * Map of raw link target → painted color recorded for one page (the exact
	 * colors the CM6 decorations / Reading view painted there, repair shifts
	 * included). `sourcePath` undefined = the active file; null = empty map.
	 * Returns a copy; pure read. Optional (additive in API v1).
	 */
	getPageColors?(sourcePath?: string | null): ReadonlyMap<string, string>;

	/**
	 * Monotonic revision that changes whenever the cached base colors (and
	 * therefore getTargetColorMap) may be stale. Note: the page-color registry
	 * is NOT covered by this counter — peers tracking display colors should
	 * re-read on every `link-colorer:recolor` event instead. Optional
	 * (additive in API v1).
	 */
	getColorRevision?(): number;

	/**
	 * Batch convenience: returns a map of text -> color (or null).
	 *
	 * Each requested text is mapped through getColorForLink, so a disposed or
	 * unloaded API yields per-text nulls. Only invalid input (non-array)
	 * returns {}.
	 */
	getColorsForLinks(texts: string[]): Record<string, string | null>;

	/**
	 * Register a callback that runs whenever colors are recalculated.
	 * The callback is registered with the plugin so it is cleaned up on unload.
	 *
	 * Returns an unsubscribe function that removes just this callback (safe to
	 * call more than once). Call it before re-registering to avoid stacking
	 * duplicate handlers. Callers that ignore the return value keep working;
	 * the handler is still cleaned up automatically on plugin unload.
	 */
	onRecolor(cb: () => void | Promise<void>): () => void;
}

/** Null-object API returned by getApi() before the plugin has loaded. */
const stubApiSingleton: LinkColorerApi = {
	version: 1,
	isReady: () => false,
	getColorForLink: () => null,
	getDisplayColorForLink: () => null,
	getPageColors: () => new Map<string, string>(),
	getColorRevision: () => 0,
	getColorsForLinks: (texts) => {
		const result: Record<string, string | null> = {};
		for (const text of texts) {
			result[text] = null;
		}
		return result;
	},
	onRecolor: () => () => {},
};

export function createStubApi(): LinkColorerApi {
	return stubApiSingleton;
}

const apiStates = new WeakMap<LinkColorerApi, { disposed: boolean }>();

/** Mark a real public API as disposed so stale references become inert. */
export function disposeApi(api: LinkColorerApi): void {
	const state = apiStates.get(api);
	if (state) state.disposed = true;
}

function isDarkMode(): boolean {
	if (typeof document === "undefined") return false;
	return document.body.classList.contains("theme-dark");
}

function getPluginSettings(plugin: LinkColorPluginLike): LinkColorSettings | null {
	const settings = plugin.settings;
	if (!settings) return null;
	return settings;
}

/** Fire the public recolor event with a stable payload shape. */
export function emitRecolorEvent(
	plugin: LinkColorPluginLike,
	reason: 'settings' | 'reroll' | 'auto-reroll' | 'page-update' | 'theme',
): void {
	plugin.app.workspace.trigger('link-colorer:recolor', { reason });
}

/**
 * Build a map of cleaned link text → rendered color from the current color
 * cache.
 *
 * Pure read: never mutates caches, usage stats, or collision statistics.
 * Bounded by the in-memory color cache (LRU, at most a few thousand entries);
 * it never scans the vault. Only complete cache entries (color + palette
 * index, the same completeness rule as lookupCachedColor) are included —
 * that is the set of texts whose on-screen color is already pinned. Keys are
 * the cleaned (prefix-stripped, lowercased) link text used as the cache-key
 * suffix. If several cache keys map to the same cleaned text (rare, but
 * expected after a palette/seed change while old-generation entries are still
 * cached), the last entry wins: cache iteration follows recency, so the newer
 * generation's color supersedes the older one.
 */
export function buildTargetColorMap(): Map<string, string> {
	const result = new Map<string, string>();
	for (const [cacheKey, color] of textColorMap.entries()) {
		if (!linkPaletteIndexMap.has(cacheKey)) continue;
		const text = extractLinkTextFromCacheKey(cacheKey);
		// Unconditional set: with duplicate generations in the cache the last
		// (newest) entry must win — a keep-first check would pin the outdated
		// pre-change color until eviction.
		if (text) result.set(text, color);
	}
	return result;
}

/**
 * Create the public API bound to a loaded plugin instance.
 *
 * The same object is returned by `plugin.getApi()` and assigned to
 * `window.linkColorerApi` during `onload`; it is removed on `onunload`.
 */
export function createPublicApi(plugin: LinkColorPluginLike): LinkColorerApi {
	const state = { disposed: false };
	const api: LinkColorerApi = {
		version: 1,

		isReady() {
			return !state.disposed && getPluginSettings(plugin) !== null;
		},

		getColorForLink(text: string): string | null {
			try {
				if (state.disposed) return null;
				if (typeof text !== "string") return null;
				const trimmed = text.trim();
				if (trimmed.length === 0) return null;

				const settings = getPluginSettings(plugin);
				if (!settings) return null;

				const isDark = isDarkMode();

				// Cache hit: exact on-screen color, no mutation.
				const cached = lookupCachedColor(text, settings, isDark);
				if (cached !== undefined) return cached;

				// Cache miss: predict Live Preview's first paint deterministically.
				let workingText = text;
				if (settings.ignorePrefix) {
					const stripped = stripPrefix(workingText);
					if (stripped !== null) workingText = stripped;
				}
				const cleaned = workingText.trim().toLowerCase();

				if (settings.hashMode === "random") {
					return computeRandomColorWithoutCaching(
						cleaned,
						settings,
						isDark,
						settings.customSeed,
					).color;
				}
				return computeColorWithoutCaching(
					cleaned,
					settings,
					isDark,
					settings.customSeed,
				).color;
			} catch (error) {
				console.warn("[Link Colorer] public API getColorForLink failed:", error);
				return null;
			}
		},

		getDisplayColorForLink(
			text: string,
			options?: LinkColorDisplayOptions,
		): string | null {
			try {
				if (state.disposed) return null;
				if (typeof text !== "string") return null;
				const trimmed = text.trim();
				if (trimmed.length === 0) return null;

				const settings = getPluginSettings(plugin);
				if (!settings) return null;

				// Page resolution: explicit option wins; undefined → active file;
				// null skips the registry entirely.
				let sourcePath = options?.sourcePath;
				if (sourcePath === undefined) {
					sourcePath = plugin.app.workspace.getActiveFile?.()?.path ?? null;
				}
				if (sourcePath) {
					const onPage = lookupPageColor(sourcePath, text, settings);
					if (onPage !== undefined) return onPage;
				}

				const isDark = isDarkMode();

				// Cached base color: exact on-screen color whenever per-page
				// repair did not shift this link.
				const cached = lookupCachedColor(text, settings, isDark);
				if (cached !== undefined) return cached;
				if (text.includes("/") || /\.md$/i.test(text)) {
					const cachedBase = lookupCachedColor(
						basenameWithoutMd(text),
						settings,
						isDark,
					);
					if (cachedBase !== undefined) return cachedBase;
				}

				// cachedOnly forbids the deterministic prediction.
				if (options?.cachedOnly) return null;

				// Cache miss: predict Live Preview's first paint deterministically
				// (identical to getColorForLink's miss path).
				let workingText = text;
				if (settings.ignorePrefix) {
					const stripped = stripPrefix(workingText);
					if (stripped !== null) workingText = stripped;
				}
				const cleaned = workingText.trim().toLowerCase();

				if (settings.hashMode === "random") {
					return computeRandomColorWithoutCaching(
						cleaned,
						settings,
						isDark,
						settings.customSeed,
					).color;
				}
				return computeColorWithoutCaching(
					cleaned,
					settings,
					isDark,
					settings.customSeed,
				).color;
			} catch (error) {
				console.warn("[Link Colorer] public API getDisplayColorForLink failed:", error);
				return null;
			}
		},

		getPageColors(sourcePath?: string | null): ReadonlyMap<string, string> {
			try {
				if (state.disposed) return new Map<string, string>();
				let resolved = sourcePath;
				if (resolved === undefined) {
					resolved = plugin.app.workspace.getActiveFile?.()?.path ?? null;
				}
				if (!resolved) return new Map<string, string>();
				return getPageColorMap(resolved);
			} catch (error) {
				console.warn("[Link Colorer] public API getPageColors failed:", error);
				return new Map<string, string>();
			}
		},

		getColorRevision(): number {
			try {
				if (state.disposed) return 0;
				return plugin.getColorRevision?.() ?? 0;
			} catch (error) {
				console.warn("[Link Colorer] public API getColorRevision failed:", error);
				return 0;
			}
		},

		getColorsForLinks(texts: string[]): Record<string, string | null> {
			const result: Record<string, string | null> = {};
			try {
				if (!Array.isArray(texts)) return result;
				for (const text of texts) {
					result[text] = api.getColorForLink(text);
				}
			} catch (error) {
				console.warn("[Link Colorer] public API getColorsForLinks failed:", error);
			}
			return result;
		},

		onRecolor(cb: () => void | Promise<void>): () => void {
			const eventRef = plugin.app.workspace.on("link-colorer:recolor", async () => {
				try {
					const maybePromise = cb();
					if (maybePromise && typeof maybePromise.then === "function") {
						await maybePromise;
					}
				} catch (error) {
					console.warn("[Link Colorer] public API recolor callback failed:", error);
				}
			});
			plugin.registerEvent(eventRef);
			return () => plugin.app.workspace.offref(eventRef);
		},
	};

	apiStates.set(api, state);
	return api;
}
