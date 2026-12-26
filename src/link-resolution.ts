/**
 * Link resolution verdicts (pure core — no Obsidian imports).
 *
 * Mirrors the page-repair.ts / indicators.ts split: all resolution logic is
 * unit-testable in vitest; the only file allowed to touch Obsidian APIs is
 * link-resolution-adapter.ts. A verdict answers ONE question per link
 * target: does it point at a note that exists ("resolved") or not
 * ("unresolved")? "unknown" is the safe third answer — cold start (the
 * metadata index has not been resolved yet) or no source context — and
 * painters must treat it as vivid/unmarked, never muted.
 */

import { LRUCache } from "./lru-cache";

export type LinkResolutionVerdict = "resolved" | "unresolved" | "unknown";

/** CSS class emitted on unresolved links when the style marks them. */
export const UNRESOLVED_CLASS = "lc-unresolved";

/**
 * Resolver contract the adapter injects: truthy return = resolved. Kept as
 * a bare function type so the memo can be driven with a stub in tests.
 */
export type LinkResolver = (linkpath: string, sourcePath: string) => unknown;

// --- Resolution revision (mirror of color-core's darkModeRevision pattern) ---

let resolutionRevision = 0;

/** Monotonic revision, bumped whenever the resolution index changed. */
export function getResolutionRevision(): number {
	return resolutionRevision;
}

/** Increment the revision (vault create/delete/rename, index rebuilds). */
export function bumpResolutionRevision(): void {
	resolutionRevision++;
}

/**
 * Reset the revision. Kept for symmetry with the darkModeRevision pattern and
 * for tests; a real unload discards this module instance entirely, so nothing
 * in the plugin calls this.
 */
export function resetResolutionRevision(): void {
	resolutionRevision = 0;
}

// --- Target cleaning ---

/**
 * Strip heading/block subpaths and stray pipes from a link target before
 * resolution ("Note#Heading", "Note#^block", "Note|Alias" → "Note").
 * getFirstLinkpathDest handles "#" itself; stripping here keeps the memo key
 * and the resolver on the same string (same rule as indicators-adapter).
 */
export function stripLinkSubpath(linkpath: string): string {
	return linkpath.trim().split(/[#^|]/u)[0] ?? "";
}

/**
 * Resolution-state key: source context + cleaned linkpath. Two source files
 * resolving the same ambiguous basename to DIFFERENT targets must not share
 * one entry (a vault-root "" source must not overwrite a real one).
 */
export function composeResolutionKey(
	sourcePath: string | null,
	linkpath: string,
): string {
	return `${sourcePath ?? ""}\u0000${linkpath}`;
}

// --- LRU memo ---

export class LinkResolutionMemo {
	private readonly memo: LRUCache<string, LinkResolutionVerdict>;
	private readonly resolve: LinkResolver;
	/**
	 * Cold-start gate: until the metadata index has been resolved at least
	 * once, every verdict is "unknown" and skips the memo — a pre-warm
	 * miss is NOT a real "unresolved", and caching it would paint muted
	 * links that resolve a second later.
	 */
	private ready = false;

	constructor(resolve: LinkResolver, maxSize: number) {
		this.resolve = resolve;
		this.memo = new LRUCache<string, LinkResolutionVerdict>({ maxSize });
	}

	/** Flip the cold-start gate (first metadataCache "resolved", or a warm index). */
	setReady(): void {
		this.ready = true;
	}

	isReady(): boolean {
		return this.ready;
	}

	/**
	 * Verdict for one target as painted. "unknown" for a null source context
	 * (view without an owning file), an empty target after stripping, or a
	 * not-yet-ready index — painters render those vivid and unmarked.
	 */
	verdict(sourcePath: string | null, rawLinkpath: string): LinkResolutionVerdict {
		if (!this.ready || sourcePath === null) return "unknown";
		const linkpath = stripLinkSubpath(rawLinkpath);
		if (!linkpath) return "unknown";
		const key = composeResolutionKey(sourcePath, linkpath);
		const cached = this.memo.get(key);
		if (cached !== undefined) return cached;
		const verdict: LinkResolutionVerdict = this.resolve(linkpath, sourcePath)
			? "resolved"
			: "unresolved";
		this.memo.set(key, verdict);
		return verdict;
	}

	/** Full wipe — wired into the adapter's wholesale invalidation. */
	clear(): void {
		this.memo.clear();
	}
}
