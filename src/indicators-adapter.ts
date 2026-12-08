/**
 * Metadata adapter for gender indicators — the ONLY indicator-layer file that
 * touches Obsidian APIs (mirrors the page-repair.ts split: pure core in
 * indicators.ts, Obsidian glue here).
 *
 * Data shape (research/novel-vault-link-metadata.md): target files like
 * `Char - Nara Fumika.md` carry Dataview INLINE fields in the body
 * (`gender:: Female`); YAML frontmatter holds only `aliases`. Gender coverage
 * is 52% and values are messy — unknown → no marker, ever.
 *
 * Performance rules (research/non-color-indicators-prep memo §D are law):
 * decoration builds are SYNCHRONOUS and never block — they consult the memo
 * map (miss → no marker) and queue misses into a batched async backfill
 * (max 4 concurrent reads). Cold-start resolution failures are NEVER cached
 * as final (short-TTL retry guard only). Every lookup is LRU-cached; fills
 * bump the indicator revision and trigger a debounced view refresh.
 */
import { type EditorView } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { LRUCache } from "./lru-cache";
import { getCurrentConfig } from "./performance-config";
import {
	bumpIndicatorRevision,
	extractInlineFieldValue,
	getIndicatorMap,
	INDICATOR_F_CLASS,
	INDICATOR_M_CLASS,
	indicatorClass,
	matchesIndicatorPrefix,
	normalizeGender,
	parseIndicatorPrefixes,
	resetIndicatorState,
	type IndicatorKind,
} from "./indicators";
import type { LinkColorSettings } from "./settings-data";

/** Structural slice of the plugin/app the adapter needs (keeps tests mockable). */
export interface IndicatorHost {
	settings: LinkColorSettings;
	app: {
		vault: {
			cachedRead(file: { path: string }): Promise<string>;
		};
		metadataCache: {
			getFirstLinkpathDest(
				linkpath: string,
				sourcePath: string,
			): { path: string; stat: { mtime: number } } | null;
			getFileCache(
				file: { path: string },
			): { frontmatter?: Record<string, unknown> } | null;
			on(name: string, callback: (file: { path: string }) => void): unknown;
		};
	};
	registerEvent(reference: unknown): void;
	refreshIndicators(): void;
}

interface TargetEntry {
	kind: IndicatorKind | null;
	path: string;
}

interface BackfillJob {
	target: string;
	sourcePath: string;
}

/**
 * Resolution-state key: source context + cleaned target text. Two source
 * files resolving the same ambiguous basename to DIFFERENT targets must not
 * share one entry (a vault-root "" source must not overwrite a real one).
 */
function composeEntryKey(rawTarget: string, sourcePath: string | null): string {
	return `${sourcePath ?? ""}|${rawTarget.trim().toLowerCase()}`;
}

const MAX_CONCURRENT_READS = 4;
const UNRESOLVED_RETRY_MS = 5000;
const METADATA_DEBOUNCE_MS = 500;
const REFRESH_DEBOUNCE_MS = 250;

export class IndicatorAdapter {
	private readonly host: IndicatorHost;
	/** `path|mtime` → normalized gender (null = known-no-gender, final). */
	private readonly genderByFile: LRUCache<string, IndicatorKind | null>;
	/**
	 * `sourcePath|cleaned target` → resolved entry. Keyed per source context:
	 * ambiguous duplicate basenames resolve differently from different source
	 * files, and a wrong vault-root resolution must not stick globally.
	 */
	private readonly targetEntries: LRUCache<string, TargetEntry>;
	/** Composed key → last failed-resolution attempt (cold-start guard). */
	private readonly resolveAttempts: LRUCache<string, number>;
	private readonly pending = new Map<string, BackfillJob>();
	private readonly resolving = new Set<string>();
	private activeReads = 0;
	private pumpScheduled = false;
	private storedNewValue = false;
	/**
	 * Bumped by invalidateFile()/resetState(): in-flight resolves capture it at
	 * start and discard their value (never store) when it changed — otherwise a
	 * read landing AFTER a metadata purge would re-write the pre-edit gender
	 * and the stale marker would persist.
	 */
	private generation = 0;
	private readonly onMetadataChanged: ((file: { path: string }) => void) & {
		cancel(): void;
	};
	private readonly refresh: (() => void) & { cancel(): void };
	private syncedKey: string | null = null;
	private syncedPrefixes: string | null = null;

	constructor(host: IndicatorHost) {
		this.host = host;
		const maxSize = getCurrentConfig().maxCacheSize;
		this.genderByFile = new LRUCache<string, IndicatorKind | null>({ maxSize });
		this.targetEntries = new LRUCache<string, TargetEntry>({ maxSize });
		this.resolveAttempts = new LRUCache<string, number>({ maxSize });
		this.onMetadataChanged = this.debounce(
			(file: { path: string }) => this.invalidateFile(file.path),
			METADATA_DEBOUNCE_MS,
		);
		this.refresh = this.debounce(() => this.host.refreshIndicators(), REFRESH_DEBOUNCE_MS);
	}

	/** Wire the metadataCache "changed" listener through the host plugin. */
	attach(): void {
		this.host.registerEvent(
			this.host.app.metadataCache.on("changed", (file) => {
				this.onMetadataChanged(file);
			}),
		);
	}

	/**
	 * Synchronous per-target lookup for decoration builds. Returns "" when no
	 * marker applies (disabled, prefix miss, unresolved, data not loaded yet).
	 * Prefix-matched targets missing data are queued for async backfill — the
	 * CURRENT build renders without a marker; the backfill bumps the revision
	 * and refreshes views when it lands.
	 */
	syncIndicatorClass(rawTarget: string, sourcePath: string | null): string {
		const settings = this.host.settings;
		if (!settings.indicatorsEnabled) return "";
		const key = composeEntryKey(rawTarget, sourcePath);
		const kind = getIndicatorMap(() => this.buildKindMap()).get(key);
		if (kind) return indicatorClass(kind);
		this.queueBackfill(rawTarget, key, sourcePath);
		return "";
	}

	/** Owning file path for a CM6 editor view (Live Preview / Source mode). */
	sourcePathFromView(view: EditorView): string | null {
		// Tolerant of fake/partial views (unit tests drive buildDecorations
		// with `{ visibleRanges: [] }`); real views always carry state.
		const state = (view as { state?: unknown }).state as
			| { field(field: unknown, required?: boolean): unknown }
			| undefined;
		if (!state) return null;
		const info = state.field(editorInfoField, false) as
			| { file?: { path: string } | null }
			| undefined;
		return info?.file?.path ?? null;
	}

	/**
	 * Reading-view helper: set the marker class on an <a>, clearing any stale
	 * one. Reading-view recoloring reuses existing DOM nodes, so a class that
	 * no longer applies (settings changed, gender field edited) must be
	 * removed, not just re-added. No-op for "".
	 */
	syncElementClass(el: HTMLElement, cls: string): void {
		for (const kind of [INDICATOR_F_CLASS, INDICATOR_M_CLASS]) {
			if (kind !== cls) el.classList.remove(kind);
		}
		if (cls.length > 0) el.classList.add(cls);
	}

	/**
	 * Apply indicator settings: sync the managed style tag, and reset cached
	 * genders when the data-source settings (key/prefixes) changed since the
	 * last sync — cached values would be stale for the new source. Called from
	 * saveSettings() and onload().
	 */
	syncSettings(): void {
		this.syncGlyphProperties();
		const key = this.host.settings.indicatorKey.trim();
		const prefixes = this.host.settings.indicatorPrefixes;
		if (
			this.syncedKey !== null &&
			(this.syncedKey !== key || this.syncedPrefixes !== prefixes)
		) {
			this.resetState();
		}
		this.syncedKey = key;
		this.syncedPrefixes = prefixes;
	}

	/**
	 * metadataCache "changed" → invalidate affected entries (debounced 500ms,
	 * Supercharged-Links precedent). The mtime in the genderByFile key makes
	 * edits a natural miss; this purges the target-text memo too.
	 */
	invalidateFile(path: string): void {
		// In-flight resolves that started before this edit are stale now.
		this.generation++;
		let changed = false;
		for (const key of [...this.genderByFile.keys()]) {
			if (key.startsWith(`${path}|`)) {
				this.genderByFile.delete(key);
				changed = true;
			}
		}
		for (const [key, entry] of [...this.targetEntries.entries()]) {
			if (entry.path === path) {
				this.targetEntries.delete(key);
				changed = true;
			}
		}
		if (changed) {
			bumpIndicatorRevision();
			this.refresh();
		}
	}

	/** Full wipe — wired into resetColorState/onunload/css-change/hash-mode wipe. */
	resetState(): void {
		// In-flight resolves started before the wipe must not re-store values
		// from the purged state (they discard when the generation differs).
		this.generation++;
		this.genderByFile.clear();
		this.targetEntries.clear();
		this.resolveAttempts.clear();
		this.pending.clear();
		this.resolving.clear();
		// Do NOT zero activeReads here: reads already in flight hold their
		// slots and release them via the floor-guarded decrement when their
		// promises settle — zeroing would drive the counter negative and
		// stall the pump below zero.
		this.storedNewValue = false;
		resetIndicatorState();
	}

	/** Unload cleanup: drop state, cancel timers, clear the body glyph props. */
	dispose(): void {
		this.resetState();
		this.onMetadataChanged.cancel();
		this.refresh.cancel();
		const style = this.bodyStyle();
		if (style) {
			style.removeProperty("--lc-ind-f");
			style.removeProperty("--lc-ind-m");
		}
		this.syncedKey = null;
		this.syncedPrefixes = null;
	}

	/** Test/debug hook: resolves when no queued or active backfill reads remain. */
	whenIdle(): Promise<void> {
		return new Promise((resolve) => {
			const check = () => {
				if (this.activeReads === 0 && this.pending.size === 0) {
					resolve();
					return;
				}
				setTimeout(check, 5);
			};
			check();
		});
	}

	// --- internals ---

	private buildKindMap(): Map<string, IndicatorKind> {
		const map = new Map<string, IndicatorKind>();
		for (const [key, entry] of this.targetEntries.entries()) {
			if (entry.kind !== null) map.set(key, entry.kind);
		}
		return map;
	}

	private queueBackfill(
		rawTarget: string,
		key: string,
		sourcePath: string | null,
	): void {
		if (this.targetEntries.has(key) || this.resolving.has(key) || this.pending.has(key)) {
			return;
		}
		const attemptedAt = this.resolveAttempts.get(key);
		if (attemptedAt !== undefined && Date.now() - attemptedAt < UNRESOLVED_RETRY_MS) {
			return;
		}
		const prefixes = parseIndicatorPrefixes(this.host.settings.indicatorPrefixes);
		if (!matchesIndicatorPrefix(rawTarget, prefixes)) return;
		this.pending.set(key, { target: rawTarget, sourcePath: sourcePath ?? "" });
		this.schedulePump();
	}

	private schedulePump(): void {
		if (this.pumpScheduled) return;
		this.pumpScheduled = true;
		setTimeout(() => {
			this.pumpScheduled = false;
			this.pump();
		}, 0);
	}

	private pump(): void {
		while (this.activeReads < MAX_CONCURRENT_READS && this.pending.size > 0) {
			const next = this.pending.entries().next();
			if (next.done) break;
			const [key, job] = next.value;
			this.pending.delete(key);
			this.resolving.add(key);
			this.activeReads += 1;
			void this.resolveTarget(key, job)
				.catch(() => {
					// vault.cachedRead rejects when the target file is deleted
					// mid-flight (sync/iCloud): nothing was cached, the slot
					// must still be released and the pump must keep draining.
					return false;
				})
				.then((stored) => {
					this.resolving.delete(key);
					this.activeReads = Math.max(0, this.activeReads - 1);
					if (stored) this.storedNewValue = true;
					this.pump();
					// Batched peer signal: one revision bump + refresh per drain,
					// and only when something actually landed in the caches.
					if (
						this.activeReads === 0 &&
						this.pending.size === 0 &&
						this.storedNewValue
					) {
						this.storedNewValue = false;
						bumpIndicatorRevision();
						this.refresh();
					}
				});
		}
	}

	/**
	 * Resolve one queued target and cache its gender. Returns true when a new
	 * value landed (false: unresolved — never cached as final — or unchanged).
	 */
	private async resolveTarget(key: string, job: BackfillJob): Promise<boolean> {
		// Heading/block subpaths and stray pipes are linkpath noise for
		// resolution; getFirstLinkpathDest handles "#" itself, but stripping
		// here keeps the classifier and resolver on the same string.
		const linkpath = job.target.trim().split(/[#^|]/u)[0] ?? "";
		const dest = this.host.app.metadataCache.getFirstLinkpathDest(
			linkpath,
			job.sourcePath,
		);
		if (!dest) {
			// Cold start (mobile metadata index not ready) or genuinely
			// unresolved: record the attempt only — a short-TTL retry guard,
			// never a final cache entry.
			this.resolveAttempts.set(key, Date.now());
			return false;
		}
		// Per-file gender is cached under the file's mtime, so a second link
		// (or a post-invalidation requeue) never re-reads the same file.
		const lruKey = `${dest.path}|${dest.stat.mtime}`;
		const cached = this.genderByFile.get(lruKey);
		if (cached !== undefined) {
			return this.storeKind(key, lruKey, cached, dest.path);
		}
		// Stale-refill guard: if invalidateFile()/resetState() bumped the
		// generation while this read was in flight, the value describes the
		// pre-edit state — discard it rather than re-purging it into the maps.
		const generation = this.generation;
		const kind = await this.readGender(dest);
		if (generation !== this.generation) {
			return false;
		}
		return this.storeKind(key, lruKey, kind, dest.path);
	}

	private storeKind(
		key: string,
		lruKey: string,
		kind: IndicatorKind | null,
		path: string,
	): boolean {
		this.resolveAttempts.delete(key);
		this.genderByFile.set(lruKey, kind);
		const previous = this.targetEntries.get(key);
		this.targetEntries.set(key, { kind, path });
		return (
			previous === undefined ||
			previous.kind !== kind ||
			previous.path !== path
		);
	}

	/**
	 * Frontmatter-first for future-proofing, then the Dataview inline field in
	 * the body (`gender:: Female`) — the syntax the vault actually uses. Files
	 * are ~500 bytes, so cachedRead is cheap; values normalize to f/m/null. A
	 * frontmatter key that is PRESENT but null/empty/unknown ("Other") is not
	 * a verdict — fall through to the body field before giving up.
	 */
	private async readGender(file: {
		path: string;
	}): Promise<IndicatorKind | null> {
		const key = this.host.settings.indicatorKey.trim();
		if (key.length === 0) return null;
		const frontmatterValue =
			this.host.app.metadataCache.getFileCache(file)?.frontmatter?.[key];
		const frontmatterKind = normalizeGender(frontmatterValue);
		if (frontmatterKind !== null) return frontmatterKind;
		const body = await this.host.app.vault.cachedRead(file);
		return normalizeGender(extractInlineFieldValue(body, key));
	}

	// --- managed glyph properties (custom properties on <body>; no extra DOM node) ---

	/**
	 * The glyph CHARACTER lives in CSS custom properties on <body> so
	 * styles.css can say `content: var(--lc-ind-*, none)`: geometry stays in
	 * the stylesheet, the feature is off when the properties are absent
	 * (disabled setting, empty glyph field, or no DOM at all), and no <style>
	 * element is created. Values are the quoted content strings ("❀") or the
	 * bare keyword `none` for an empty glyph field.
	 */
	private syncGlyphProperties(): void {
		const style = this.bodyStyle();
		if (!style) return;
		if (!this.host.settings.indicatorsEnabled) {
			style.removeProperty("--lc-ind-f");
			style.removeProperty("--lc-ind-m");
			return;
		}
		style.setProperty(
			"--lc-ind-f",
			this.contentValue(this.host.settings.indicatorFemaleGlyph),
		);
		style.setProperty(
			"--lc-ind-m",
			this.contentValue(this.host.settings.indicatorMaleGlyph),
		);
	}

	/** Body style, guarded: vitest (and stubbed documents) may have no real DOM. */
	private bodyStyle(): CSSStyleDeclaration | undefined {
		if (typeof document === "undefined") return undefined;
		const style = (document as { body?: { style?: CSSStyleDeclaration } })
			.body?.style;
		return style ?? undefined;
	}

	/**
	 * Wrap a glyph for emission as a CSS `content` string. Backslashes and
	 * double quotes are escaped for the quoted content value.
	 *
	 * On macOS the plain ⚔ (U+2694) is absent from the configured text fonts,
	 * so Obsidian's renderer falls back to Apple Color Emoji, which paints the
	 * glyph gold and ignores `color` / `-webkit-text-fill-color`. Appending
	 * U+FE0E (VARIATION SELECTOR-15) forces TEXT presentation, making the
	 * glyph monochrome so it follows the link colour set by our inline styles.
	 * The guard keeps an already-normalized value from being doubled.
	 */
	private contentValue(glyph: string): string {
		const escaped = glyph.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
		const normalized = escaped.length > 0 && !escaped.includes("\uFE0E")
			? `${escaped}\uFE0E`
			: escaped;
		return normalized.length > 0 ? `"${normalized}"` : "none";
	}

	// --- tiny window-free debounce (the shared util couples to window.setTimeout) ---

	private debounce<A extends unknown[]>(
		fn: (...args: A) => void,
		waitMs: number,
	): ((...args: A) => void) & { cancel(): void } {
		let timer: ReturnType<typeof setTimeout> | null = null;
		const debounced = (...args: A) => {
			if (timer !== null) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = null;
				fn(...args);
			}, waitMs);
		};
		debounced.cancel = () => {
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
		};
		return debounced;
	}
}
