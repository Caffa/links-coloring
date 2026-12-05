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

const MAX_CONCURRENT_READS = 4;
const UNRESOLVED_RETRY_MS = 5000;
const METADATA_DEBOUNCE_MS = 500;
const REFRESH_DEBOUNCE_MS = 250;

export class IndicatorAdapter {
	private readonly host: IndicatorHost;
	/** `path|mtime` → normalized gender (null = known-no-gender, final). */
	private readonly genderByFile: LRUCache<string, IndicatorKind | null>;
	/** Cleaned target text → entry; memoizes per unique target text. */
	private readonly targetEntries: LRUCache<string, TargetEntry>;
	/** Cleaned target text → last failed-resolution attempt (cold-start guard). */
	private readonly resolveAttempts: LRUCache<string, number>;
	private readonly pending = new Map<string, BackfillJob>();
	private readonly resolving = new Set<string>();
	private activeReads = 0;
	private pumpScheduled = false;
	private storedNewValue = false;
	private readonly onMetadataChanged: ((file: { path: string }) => void) & {
		cancel(): void;
	};
	private readonly refresh: (() => void) & { cancel(): void };
	private styleEl: HTMLStyleElement | null = null;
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
		const key = rawTarget.trim().toLowerCase();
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
		this.syncStyleTag();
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
		this.genderByFile.clear();
		this.targetEntries.clear();
		this.resolveAttempts.clear();
		this.pending.clear();
		this.resolving.clear();
		this.activeReads = 0;
		this.storedNewValue = false;
		resetIndicatorState();
	}

	/** Unload cleanup: drop state, cancel timers, remove the managed style tag. */
	dispose(): void {
		this.resetState();
		this.onMetadataChanged.cancel();
		this.refresh.cancel();
		if (this.styleEl) {
			this.styleEl.remove();
			this.styleEl = null;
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
			void this.resolveTarget(key, job).then((stored) => {
				this.resolving.delete(key);
				this.activeReads -= 1;
				if (stored) this.storedNewValue = true;
				this.pump();
				// Batched peer signal: one revision bump + refresh per drain,
				// and only when something actually landed in the caches.
				if (this.activeReads === 0 && this.pending.size === 0 && this.storedNewValue) {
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
		const dest = this.host.app.metadataCache.getFirstLinkpathDest(
			job.target.trim(),
			job.sourcePath,
		);
		if (!dest) {
			// Cold start (mobile metadata index not ready) or genuinely
			// unresolved: record the attempt only — a short-TTL retry guard,
			// never a final cache entry.
			this.resolveAttempts.set(key, Date.now());
			return false;
		}
		const kind = await this.readGender(dest);
		this.resolveAttempts.delete(key);
		this.genderByFile.set(`${dest.path}|${dest.stat.mtime}`, kind);
		const previous = this.targetEntries.get(key);
		this.targetEntries.set(key, { kind, path: dest.path });
		return (
			previous === undefined ||
			previous.kind !== kind ||
			previous.path !== dest.path
		);
	}

	/**
	 * Frontmatter-first for future-proofing, then the Dataview inline field in
	 * the body (`gender:: Female`) — the syntax the vault actually uses. Files
	 * are ~500 bytes, so cachedRead is cheap; values normalize to f/m/null.
	 */
	private async readGender(file: {
		path: string;
	}): Promise<IndicatorKind | null> {
		const key = this.host.settings.indicatorKey.trim();
		if (key.length === 0) return null;
		const frontmatterValue =
			this.host.app.metadataCache.getFileCache(file)?.frontmatter?.[key];
		if (frontmatterValue !== undefined) {
			return normalizeGender(frontmatterValue);
		}
		const body = await this.host.app.vault.cachedRead(file);
		return normalizeGender(extractInlineFieldValue(body, key));
	}

	// --- managed style tag (dynamic glyph content; static geometry in styles.css) ---

	private syncStyleTag(): void {
		// Node/defensive guard: vitest (and some embedded contexts) have no
		// DOM at all — plugin-api tests stub `document` down to body.classList.
		if (
			typeof document === "undefined" ||
			typeof (document as { createElement?: unknown }).createElement !== "function"
		) {
			return;
		}
		if (!this.styleEl) {
			this.styleEl = document.createElement("style");
			this.styleEl.id = "link-colorer-indicator-glyphs";
			document.head.appendChild(this.styleEl);
		}
		this.styleEl.textContent = this.styleTagText();
	}

	private styleTagText(): string {
		const settings = this.host.settings;
		if (!settings.indicatorsEnabled) return "";
		const rules = [
			this.contentRule("lc-ind-f", settings.indicatorFemaleGlyph),
			this.contentRule("lc-ind-m", settings.indicatorMaleGlyph),
		];
		return rules.join("");
	}

	private contentRule(className: string, glyph: string): string {
		if (glyph.length === 0) {
			return `.${className}::before{content:none}`;
		}
		const escaped = glyph.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
		return `.${className}::before{content:"${escaped}"}`;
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
