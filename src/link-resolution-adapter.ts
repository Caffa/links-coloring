/**
 * Metadata adapter for link resolution — the ONLY resolution file that
 * touches Obsidian APIs (mirrors the indicators split: pure core in
 * link-resolution.ts, Obsidian glue here).
 *
 * The verdict memo is invalidated WHOLESALE (never per-file precise): vault
 * create/delete/rename and a metadataCache "resolved" index rebuild can each
 * change many resolutions at once, and verdicts are O(1) memo lookups — a
 * full clear + one debounced repaint is cheaper than tracking which link saw
 * which file. Every invalidation bumps the resolution revision; editor views
 * pick the bump up through the same deferred-rebuild path as indicator
 * revision bumps.
 *
 * Cold start: until the FIRST metadataCache "resolved" fires, every verdict
 * is "unknown" (vivid) — we never paint muted off a possibly-unwarmed index
 * (mobile). A warm index at attach time (resolvedLinks already populated —
 * the desktop fast path, where indexing finished before the plugin loaded)
 * skips the wait via the official API surface.
 */
import { getCurrentConfig } from "./performance-config";
import {
	LinkResolutionMemo,
	bumpResolutionRevision,
} from "./link-resolution";

/** Structural slice of the plugin/app the adapter needs (keeps tests mockable). */
export interface LinkResolutionHost {
	app: {
		vault: {
			on?(name: string, callback: (...args: unknown[]) => void): unknown;
		};
		metadataCache: {
			getFirstLinkpathDest(linkpath: string, sourcePath: string): unknown;
			on?(name: string, callback: (...args: unknown[]) => void): unknown;
		};
	};
	registerEvent(reference: unknown): void;
	/** Routine repaint hook (refreshViews dispatch:true, reconfigure:false). */
	refreshLinkResolution(): void;
}

/** Debounce window for the invalidation pipeline (indicator precedent). */
const INDEX_DEBOUNCE_MS = 500;

interface EventEmitter {
	on?(name: string, callback: (...args: unknown[]) => void): unknown;
}

export class LinkResolutionAdapter {
	private readonly host: LinkResolutionHost;
	/** `sourcePath\0linkpath` → verdict, full-cleared on every index change. */
	private readonly memo: LinkResolutionMemo;
	private readonly onIndexChanged: (() => void) & { cancel(): void };

	constructor(host: LinkResolutionHost) {
		this.host = host;
		this.memo = new LinkResolutionMemo(
			(linkpath, sourcePath) =>
				this.host.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath),
			getCurrentConfig().maxCacheSize,
		);
		this.onIndexChanged = this.debounce(() => {
			this.memo.clear();
			bumpResolutionRevision();
			this.host.refreshLinkResolution();
		}, INDEX_DEBOUNCE_MS);
	}

	/**
	 * Wire the vault/metadataCache listeners through the host plugin. The
	 * optional chaining tolerates DOM-less test stubs: without an `on` method
	 * there is nothing to listen to (and nothing can invalidate).
	 */
	attach(): void {
		this.listen(this.host.app.vault, "create", () => this.onIndexChanged());
		this.listen(this.host.app.vault, "delete", () => this.onIndexChanged());
		this.listen(this.host.app.vault, "rename", () => this.onIndexChanged());
		this.listen(this.host.app.metadataCache, "resolved", () => {
			// Obsidian re-fires "resolved" after EVERY note edit (it is the
			// resolver's onStop drain), not once per session. Verdicts read
			// only the vault file list, which the create/delete/rename
			// handlers above already cover — so act only on the FIRST fire
			// (flips the cold-start gate + one invalidation); once ready, the
			// event is a no-op.
			if (!this.memo.isReady()) {
				this.memo.setReady();
				this.onIndexChanged();
			}
		});
		// Warm index (desktop): indexing finished before the plugin loaded and
		// a "resolved" may not fire again until the next edit — seed the gate
		// from the official resolvedLinks surface instead of staying unknown.
		const resolvedLinks = (
			this.host.app.metadataCache as { resolvedLinks?: unknown }
		).resolvedLinks;
		if (resolvedLinks && Object.keys(resolvedLinks).length > 0) {
			this.memo.setReady();
		}
	}

	/**
	 * Synchronous per-target lookup for both renderers. Returns "unknown"
	 * (vivid, unmarked) before the index is ready — never a pre-warm
	 * "unresolved".
	 */
	verdict(sourcePath: string | null, rawLinkpath: string) {
		return this.memo.verdict(sourcePath, rawLinkpath);
	}

	/**
	 * Full wipe of the verdict memo. Called from dispose() (unload); there is
	 * deliberately NO wiring into resetColorState/css-change — verdicts are
	 * index-derived, and the vault/metadata index events above already clear.
	 */
	resetState(): void {
		this.memo.clear();
	}

	/** Unload cleanup: drop state, cancel pending timers. */
	dispose(): void {
		this.resetState();
		this.onIndexChanged.cancel();
	}

	// --- internals ---

	private listen(
		emitter: EventEmitter,
		event: string,
		callback: (...args: unknown[]) => void,
	): void {
		const ref = emitter.on?.(event, callback);
		if (ref !== undefined) this.host.registerEvent(ref);
	}

	// --- tiny window-free debounce (same util shape as indicators-adapter) ---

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
