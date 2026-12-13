/**
 * Per-page display-color registry (pure module — zero Obsidian imports).
 *
 * buildDecorations (CM6, full document) and whole-pane Reading-View passes
 * record the colors they actually painted for a page: the exact map (raw link
 * target → hex) and a cleaned map (prefix-stripped, lowercased target → hex)
 * for prefix-tolerant lookups. Peer plugins read these through the public API
 * to get the exact on-page painted color, including per-page ΔE00 collision
 * repair shifts that the base color caches never see.
 *
 * Snapshots are keyed by source path in a bounded LRU. Recording is
 * idempotent per snapshot content: `recordPageColors` returns true only when
 * the page's color signature changed, so callers can notify peers without
 * spamming on every repaint.
 */

import { stripPrefix } from "./color-utils";
import { type LinkColorSettings } from "./settings-data";
import { LRUCache } from "./lru-cache";

interface PageColorSnapshot {
	/** rawTarget.trim().toLowerCase() → painted hex. */
	exact: Map<string, string>;
	/** cleanLinkText(rawTarget) → painted hex (keep-first on cleaned collisions). */
	cleaned: Map<string, string>;
	/** Deterministic identity of the map content. */
	signature: string;
}

const PAGE_COLOR_LIMIT = 32;
const snapshots = new LRUCache<string, PageColorSnapshot>({ maxSize: PAGE_COLOR_LIMIT });

/** Strip folders and the .md extension: "Folder/Note.md" → "Note". */
export function basenameWithoutMd(path: string): string {
	const base = path.substring(Math.max(path.lastIndexOf("/") + 1, 0));
	return base.replace(/\.md$/i, "");
}

/**
 * The cleaning getColor applies to link text: prefix-stripped when
 * `ignorePrefix` is on, then trimmed + lowercased. Shared by record (map
 * keys) and lookup (probe keys) so both sides agree.
 */
function cleanLinkText(text: string, settings: LinkColorSettings): string {
	let working = text;
	if (settings.ignorePrefix) {
		const stripped = stripPrefix(working);
		if (stripped !== null) working = stripped;
	}
	return working.trim().toLowerCase();
}

/** Deterministic identity of an exact-map content: sorted "key=hex" pairs. */
function signatureOf(exact: Map<string, string>): string {
	const parts: string[] = [];
	for (const [key, hex] of exact) parts.push(`${key}=${hex}`);
	return parts.sort().join("|");
}

/**
 * Record the final display colors a full-page pass painted for `sourcePath`.
 * `finalColors` maps raw link targets (as painted) to hex colors.
 * Returns true only when the page's color signature changed.
 */
export function recordPageColors(
	sourcePath: string,
	// Plain-object Records are structurally ReadonlyMaps, so both Map and
	// Record callers type-check against this single parameter.
	finalColors: ReadonlyMap<string, string>,
	settings: LinkColorSettings,
): boolean {
	if (!sourcePath) return false;

	const exact = new Map<string, string>();
	const cleaned = new Map<string, string>();
	for (const [rawTarget, hex] of finalColors) {
		if (!rawTarget) continue;
		exact.set(rawTarget.trim().toLowerCase(), hex);
		const cleanedKey = cleanLinkText(rawTarget, settings);
		// Keep-first: when two raw targets clean to the same key, the first
		// one's hex wins. NOTE this is only a best-effort fallback map: under
		// per-page collision repair the later link may have been painted with a
		// page-shifted variant, so the cleaned probe can inherit the FIRST
		// same-cleaned link's color even though the exact/basename probes stay
		// target-distinct.
		if (!cleaned.has(cleanedKey)) cleaned.set(cleanedKey, hex);
	}

	const signature = signatureOf(exact);
	const previous = snapshots.get(sourcePath);
	if (previous && previous.signature === signature) return false;
	snapshots.set(sourcePath, { exact, cleaned, signature });
	return true;
}

/**
 * Look up the exact painted color for `text` on the page `sourcePath`.
 *
 * Probe order: exact[lower(text)] → when the text is a path,
 * exact[basename(lower)] → when ignorePrefix is on, cleaned[basename-or-text]
 * → cleaned[clean(text)]. Undefined when the page has no recorded snapshot or
 * no probe matches.
 */
export function lookupPageColor(
	sourcePath: string,
	text: string,
	settings: LinkColorSettings,
): string | undefined {
	const snapshot = snapshots.get(sourcePath);
	if (!snapshot) return undefined;
	const lower = text.trim().toLowerCase();
	const hit = snapshot.exact.get(lower);
	if (hit !== undefined) return hit;
	if (text.includes("/") || /\.md$/i.test(text)) {
		const pathHit = snapshot.exact.get(basenameWithoutMd(lower));
		if (pathHit !== undefined) return pathHit;
	}
	if (settings.ignorePrefix) {
		const basenameOrText = text.includes("/") || /\.md$/i.test(text)
			? basenameWithoutMd(text)
			: text;
		const cleanedHit = snapshot.cleaned.get(cleanLinkText(basenameOrText, settings));
		if (cleanedHit !== undefined) return cleanedHit;
	}
	return snapshot.cleaned.get(cleanLinkText(text, settings));
}

/**
 * Copy of the page's exact target → color map (empty when nothing recorded).
 * The copy prevents callers from mutating the snapshot.
 */
export function getPageColorMap(sourcePath: string): ReadonlyMap<string, string> {
	const snapshot = snapshots.get(sourcePath);
	return snapshot ? new Map(snapshot.exact) : new Map<string, string>();
}

/** Drop every recorded page snapshot (unload, cache reset, theme change). */
export function clearPageColors(): void {
	snapshots.clear();
}
