import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { type Extension, RangeSetBuilder } from "@codemirror/state";
import {
	Decoration,
	type DecorationSet,
	type EditorView,
	ViewPlugin,
	type ViewUpdate,
} from "@codemirror/view";
import { Plugin, type TFile, MarkdownView } from "obsidian";
import {
	colorUsageMap,
	getColor,
	getColorUsageMap,
	getTextColorMap,
	incrementDarkModeRevision,
	linkPaletteIndexMap,
	resetDarkModeRevision,
	resizeColorCaches,
	textColorMap,
} from "./color-core";
import {
	DEFAULT_SETTINGS,
	type HashMode,
	type LinkColorSettings,
} from "./settings-data";
import { LinkColorSettingTab } from "./settings";
import { CollisionModal } from "./ui/collision-modal";
import {
	buildTargetColorMap,
	createPublicApi,
	createStubApi,
	disposeApi,
	emitRecolorEvent,
	LINK_COLORER_API_VERSION,
	type LinkColorerApi,
	type LinkCoreVersion,
} from "./public-api";
import {
	updatePerformanceConfig,
	getCurrentConfig,
	getVaultSizeTier,
	getTierDisplayName,
} from "./performance-config";
import { LimitedSet, perfTracker } from "./performance-config";
import {
	MAX_CONTRAST_FLOOR,
	MIN_CONTRAST_FLOOR,
	THEME_BACKGROUNDS,
	repairPageColors,
	resetPageRepairState,
} from "./page-repair";
import { contrastRatio } from "./color-distance";
import { clearPageColors, recordPageColors } from "./page-color-registry";
import { IndicatorAdapter } from "./indicators-adapter";
import {
	INDICATOR_F_CLASS,
	INDICATOR_M_CLASS,
	chooseIndicatorCarrier,
	getIndicatorRevision,
} from "./indicators";
import { LinkResolutionAdapter } from "./link-resolution-adapter";
import {
	UNRESOLVED_CLASS,
	type LinkResolutionVerdict,
	getResolutionRevision,
} from "./link-resolution";
import { muteColor } from "./unresolved-mute";

// --- Reading view DOM coloring ---

/**
 * Inline style properties the reading-view paint pass owns. 'native'
 * unresolved handling clears them instead of painting: the renderer reuses
 * anchor elements, so stale inline colors must not survive a style switch.
 */
const INLINE_LINK_COLOR_PROPS = [
	"color",
	"-webkit-text-fill-color",
	"--link-color",
	"--link-external-color",
] as const;

/**
 * Registry entries must match ON-SCREEN colors, and unresolved targets now
 * paint muted — so mute their entries exactly as the paint step does. Only
 * the 'muted' styles actually paint a muted color: 'marked' paints vivid and
 * 'native' paints nothing of ours (Obsidian's styling shows), so those keep
 * the vivid base. Returns a COPY when muting applies — callers keep using the
 * vivid bases for painting and for the repair-map cache.
 */
function mutedForRecording(
	colors: Map<string, string>,
	verdicts: Map<string, LinkResolutionVerdict>,
	settings: LinkColorSettings,
	isDarkMode: boolean,
): Map<string, string> {
	const { unresolvedStyle, unresolvedMuteStrength } = settings;
	if (unresolvedStyle !== "muted" && unresolvedStyle !== "muted+marked") {
		return colors;
	}
	const recorded = new Map(colors);
	for (const [target, color] of recorded) {
		if (verdicts.get(target) === "unresolved") {
			recorded.set(
				target,
				muteColor(color, unresolvedMuteStrength / 100, isDarkMode, settings),
			);
		}
	}
	return recorded;
}

/**
 * Apply link colors to all internal links in a DOM element (reading view, Dataview tables, etc.).
 * Targets both <a class="internal-link"> elements and <span class="cm-hmd-internal-link"> in rendered content.
 * Works on both desktop and mobile Obsidian.
 *
 * Passes whose getColor calls pin new colors into the color caches bump the
 * peer-facing revision once (batched per element, and only when cache
 * membership actually changed — this runs per rendered section/observer pass).
 */
function colorLinksInElement(
	el: HTMLElement,
	settings: LinkColorSettings,
	plugin: LinkColorPlugin,
	sourcePath: string | null = null,
	applyIndicators = true,
	recordPage = false,
): void {
	const isDarkMode = document.body.classList.contains("theme-dark");

	// Target internal links in reading view / Dataview tables
	// Dataview uses <a> with data-href or href pointing to internal pages
	//
	// Mobile note: Obsidian mobile uses the same DOM structure for internal links,
	// but may have additional wrapper classes. The core selectors still work.
	const internalLinks = Array.from(
		el.querySelectorAll<HTMLAnchorElement>(
			'a.internal-link, a[data-href], a.is-unresolved, a.internal-link-link',
		),
	);



	// Snapshot for the conditional revision bump below: pins change the
	// membership of these caches (LRU size is O(1)).
	const textCacheSize = textColorMap.size;
	const indexCacheSize = linkPaletteIndexMap.size;

	// Collect the page's visible links and their unique targets in document
	// order — the repair pass needs the page context, not per-link colors.
	const collected: Array<{ el: HTMLAnchorElement; target: string }> = [];
	const targets: string[] = [];
	const seenTargets = new Set<string>();
	for (const link of internalLinks) {
		// Get the link target: prefer data-href (Obsidian's internal link target),
		// then href attribute, then fall back to text content
		const target =
			link.getAttribute("data-href") ||
			link.getAttribute("href") ||
			link.textContent ||
			"";
		if (!target) continue;

		// Decode the target (may be URL-encoded)
		const decodedTarget = decodeURIComponent(target);
		collected.push({ el: link, target: decodedTarget });
		if (!seenTargets.has(decodedTarget)) {
			seenTargets.add(decodedTarget);
			targets.push(decodedTarget);
		}
	}

	// Resolution verdicts for this page's unique targets. Unresolved targets
	// stay OUT of the repair walk (its near-gray ladder logic would misbehave
	// on muted colors — repair must only see vivid bases); they take their
	// WCAG-conformed base color directly below. "unknown" (cold start / no
	// source path) paints vivid, same as "resolved".
	const verdicts = new Map<string, LinkResolutionVerdict>();
	for (const target of targets) {
		verdicts.set(
			target,
			plugin.linkResolutionAdapter?.verdict(sourcePath, target) ?? "unknown",
		);
	}
	const repairableTargets = targets.filter(
		(target) => verdicts.get(target) !== "unresolved",
	);

	// One repair pass per page: earlier targets keep their base color, later
	// ones shift to a variant of their base when they sit within ΔE00 of an
	// already-assigned color. getColor already returns WCAG-conformed base
	// colors (conformance happens at color-computation time), so the walk
	// starts from legible bases; meetsContrast gates each repair variant
	// against the theme's note background.
	const backgroundHex = THEME_BACKGROUNDS[isDarkMode ? "dark" : "light"];
	const finalColors = repairPageColors(
		repairableTargets,
		(t) => getColor(t, settings, isDarkMode),
		{
			enabled: settings.pageCollisionRepair,
			threshold: settings.repairDeltaEThreshold,
			hueShiftMax: settings.repairHueShiftMax,
			lightnessShiftMax: settings.repairLightnessShiftMax,
			// Contrast gate only when enforcement is on: with it off, repair
			// variants may keep the raw palette hue even when less legible.
			// Floor is the clamped minContrastRatio setting (not a hardcoded 4.5).
			...(settings.enforceContrast
				? {
						meetsContrast: (hex: string) =>
							contrastRatio(hex, backgroundHex) >=
							Math.min(MAX_CONTRAST_FLOOR, Math.max(MIN_CONTRAST_FLOOR, settings.minContrastRatio)),
					}
				: {}),
		},
	);
	// Unresolved targets rejoin the map with their base color (no repair
	// variants): the paint loop mutes per style, and whole-page color
	// recording below stays complete for peers.
	for (const target of targets) {
		if (!finalColors.has(target)) {
			finalColors.set(target, getColor(target, settings, isDarkMode));
		}
	}

	// Whole-pane Reading-View preview passes record the page's painted colors
	// so peers can read the exact on-page colors (per-page repair included).
	// Per-section post-processor passes and source-view observers never record:
	// partial content would clobber the CM6 full-document registry.
	if (recordPage && targets.length > 0 && sourcePath) {
		const pageChanged = recordPageColors(
			sourcePath,
			mutedForRecording(finalColors, verdicts, settings, isDarkMode),
			settings,
		);
		if (
			pageChanged &&
			sourcePath === (plugin.app.workspace.getActiveFile()?.path ?? null)
		) {
			plugin.schedulePageUpdateRecolor();
		}
	}

	const unresolvedStyle = settings.unresolvedStyle;
	for (const { el: link, target } of collected) {
		const verdict = verdicts.get(target) ?? "unknown";
		if (verdict === "unresolved" && unresolvedStyle === "native") {
			// Native: leave Obsidian's own unresolved styling visible — clear
			// the inline color props (anchors are reused by the renderer, stale
			// styles from earlier passes must go) and any stale marker class.
			for (const prop of INLINE_LINK_COLOR_PROPS) {
				link.style.removeProperty(prop);
			}
			link.classList.remove(UNRESOLVED_CLASS);
			continue;
		}
		const color = finalColors.get(target);
		if (!color) continue;

		// Missing-note separation: unresolved targets keep their hue but lose
		// saturation ('muted' variants); 'marked' styles paint with the
		// dotted-underline class (plain 'muted' is desaturation ONLY). A
		// stale class from a note-creation or style switch is removed.
		let painted = color;
		if (verdict === "unresolved") {
			if (unresolvedStyle === "muted" || unresolvedStyle === "muted+marked") {
				painted = muteColor(
					color,
					settings.unresolvedMuteStrength / 100,
					isDarkMode,
					settings,
				);
			}
			if (unresolvedStyle === "marked" || unresolvedStyle === "muted+marked") {
				link.classList.add(UNRESOLVED_CLASS);
			} else {
				link.classList.remove(UNRESOLVED_CLASS);
			}
		} else {
			link.classList.remove(UNRESOLVED_CLASS);
		}

		// Apply color using style.setProperty for maximum compatibility.
		// On mobile WebKit, setAttribute("style", ...) can sometimes conflict
		// with existing theme styles or fail to override properly, while
		// style.setProperty with "important" priority is more reliable.
		link.style.setProperty("color", painted, "important");
		link.style.setProperty("-webkit-text-fill-color", painted, "important");
		link.style.setProperty("--link-color", painted, "important");
		link.style.setProperty("--link-external-color", painted, "important");
		// Gender indicator: class on the same anchor; the glyph comes from a
		// CSS ::before (content is supplied by the adapter's body properties).
		// Source-mode/LP DOM passes stay marker-free: markers there are owned
		// by the CM6 decorations, and both painting would double the glyph.
		if (applyIndicators) {
			plugin.indicatorAdapter?.syncElementClass(
				link,
				plugin.indicatorAdapter?.syncIndicatorClass(target, sourcePath) ?? "",
			);
		}
	}

	// Peer-facing signal: this pass pinned colors (new cache entries) —
	// at most one bump per element coloring pass.
	if (
		textColorMap.size !== textCacheSize ||
		linkPaletteIndexMap.size !== indexCacheSize
	) {
		plugin.bumpColorRevision();
	}
}

/**
 * Watch a container element for changes (Dataview re-renders, etc.) and re-apply link colors.
 * Returns the observer so it can be disconnected later.
 * `sourcePath` resolves link targets for indicators; `applyIndicators` is
 * false for source-view/LP containers whose markers the CM6 decorations own.
 */
function observeLinksInContainer(
	container: HTMLElement,
	_plugin: LinkColorPlugin,
	sourcePath: string | null = null,
	applyIndicators = true,
	recordPage = false,
	view: MarkdownView | null = null,
): MutationObserver {
	// Bug 8 fix: Initial coloring uses plugin.settings directly (not the captured
	// parameter), ensuring the latest settings are always used even if they changed
	// between observer creation and the first mutation.
	const plugin = _plugin;
	// Page-color recording only while the leaf actually shows Reading view: a
	// hidden preview container holds stale rendered content that must not
	// clobber the registry (the optional `?.` also tolerates test mocks).
	const recording = () => recordPage && (!view || view.getMode?.() === "preview");
	// The leaf's file changes on same-pane navigation; resolve the owning path
	// PER PASS instead of the value captured at observer creation.
	const currentSourcePath = () => view?.file?.path ?? sourcePath;
	// Initial coloring pass
	colorLinksInElement(
		container,
		plugin.settings,
		plugin,
		currentSourcePath(),
		applyIndicators,
		recording(),
	);

	const observer = new MutationObserver((mutations) => {
		// Performance: Filter mutations more aggressively
		// Only recolor if actual link elements were added/changed
		let shouldRecolor = false;
		
		for (const mutation of mutations) {
			// Skip if no nodes added
			if (mutation.type !== "childList" || mutation.addedNodes.length === 0) {
				// Check attribute changes on link elements only
				if (mutation.type === "attributes") {
					const target = mutation.target as HTMLElement;
					// Only care about link elements
					if (target.tagName === "A" && 
						(target.classList.contains("internal-link") || 
						 target.hasAttribute("data-href"))) {
						// This plugin's own indicator-class write mutates the very
						// "class" attribute this observer watches — ignore it so the
						// pass does not re-trigger itself (any other token added or
						// removed is a real renderer change and still recolors).
						if (
							mutation.attributeName === "class" &&
							isPluginOnlyClassChange(mutation.oldValue ?? null, target.className)
						) {
							continue;
						}
						shouldRecolor = true;
						break;
					}
				}
				continue;
			}
			
			// Check if added nodes contain links (more efficient than recoloring everything)
			const addedNodes = Array.from(mutation.addedNodes);
			for (const node of addedNodes) {
				if (node instanceof HTMLElement) {
					// Check if this node is a link or contains links
					if (node.tagName === "A" || node.querySelector?.('a.internal-link, a[data-href]')) {
						shouldRecolor = true;
						break;
					}
				}
			}
			
			if (shouldRecolor) break;
		}
		
		if (shouldRecolor) {
			colorLinksInElement(
				container,
				plugin.settings,
				plugin,
				currentSourcePath(),
				applyIndicators,
				recording(),
			);
		}
	});

	observer.observe(container, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeFilter: ["data-href", "href", "class"],
		attributeOldValue: true,
	});

	return observer;
}

/**
 * True when an attribute mutation is this plugin's own write: the only class
 * tokens changed are the gender-glyph marker classes (lc-ind-f/lc-ind-m) or
 * the unresolved-marker class (lc-unresolved). A real renderer change — any
 * other token added or removed, or a href/data-href change — returns false
 * (those mutations never reach here; only class is filtered this way).
 */
export function isPluginOnlyClassChange(
	oldValue: string | null,
	newValue: string,
): boolean {
	const changed: string[] = [];
	const oldTokens = new Set(oldValue?.split(/\s+/).filter(Boolean) ?? []);
	const newTokens = new Set(newValue.split(/\s+/).filter(Boolean));
	for (const token of oldTokens) if (!newTokens.has(token)) changed.push(token);
	for (const token of newTokens) if (!oldTokens.has(token)) changed.push(token);
	return changed.every(
		(token) =>
			token === INDICATOR_F_CLASS ||
			token === INDICATOR_M_CLASS ||
			token === UNRESOLVED_CLASS,
	);
}

// Track current parent folder path for folder-based re-roll
let currentParentFolderPath: string | null = null;
// Track files that have been opened (to distinguish new file opens from tab switches)
// Performance: Use LimitedSet to prevent unbounded growth
let openedFiles = new LimitedSet<string>(150); // Initial size, updated on vault detection
// Track which files have been precomputed to avoid redundant work
let precomputedFiles = new LimitedSet<string>(75); // Initial size, updated on vault detection
// Track when files were last precomputed (for cooldown)
const lastPrecomputeTime = new Map<string, number>();
// Paint generation: bumped by resetColorState() so every live view instance
// rebuilds after a cache reset even when the seed is unchanged ("Reset color
// cache"). Instances track the generation they last painted at.
let colorResetGeneration = 0;
// Hash mode whose caches have already been wiped globally. The wipe in the
// view update must run once per mode change, not once per view instance.
let wipedHashMode: HashMode | null = null;

// Memo cache for Decoration.mark instances keyed on the full spec string
// (`style|class`) so identical pending decorations reuse one instance instead
// of allocating per build. Cleared on overflow (cap) and on hash-mode wipe.
const DECORATION_MEMO_CAP = 512;
const decorationMemo = new Map<string, Decoration>();

// Mobile fix: CM6 parses only an initial window (~3000 chars) eagerly, so the
// first buildDecorations() can run against an incomplete syntax tree and
// produce (near-)empty decorations that never refresh if no transaction
// fires. Retry on a short timer until the visible range is parsed.
const PARSE_RETRY_DELAY_MS = 200;
const PARSE_RETRY_MAX = 20; // worst case ~4s of retries, then give up

// Off-paint-path rescan delay for indicator/peer-revision rebuilds
// whose repair cache would otherwise force a synchronous full-doc rescan.
const DEFERRED_REBUILD_DELAY_MS = 200;

// Scroll-idle wake-up: fast scroll leaves widget gaps in core's progressive
// rendering; repeated flagless nudges complete the native link collapse without
// waiting for the next scroll pass.
const SCROLL_IDLE_WAKE_DELAY_MS = 200;
const WAKE_ECHO_SUPPRESS_MS = 150; // on real devices the viewport echo can arrive via async measure (later than one frame); a genuine scroll within the window merely postpones its own first nudge.
const WAKE_MAX_NUDGES = 3;
const WAKE_RETRY_GAP_MS = 400;

// Counter for auto-reroll check throttling
let fileSwitchesSinceLastRerollCheck = 0;

// Debounce windows for the plugin-level ordered repaints (see
// applyColorSettingsChange / schedulePageUpdateRecolor).
const APPLY_COLOR_SETTINGS_DEBOUNCE_MS = 120;
// Peer notification debounce for page display-color changes (see
// schedulePageUpdateRecolor). Emits 'page-update' ONLY — never bumps
// colorRevision (repairMapCache keys embed getColorRevision(); a bump here
// would invalidate every editor view's repair cache per notification,
// causing scroll churn / invalidation loops).
const PAGE_UPDATE_RECOLOR_DELAY_MS = 80;

/**
 * Extract links synchronously from already-loaded content
 * Used by buildDecorations for immediate processing
 */
function extractLinksFromContent(content: string): string[] {
	if (!content) return [];

	const linkPattern = /\[\[([^\]]+)\]\]/g;
	const links: string[] = [];
	let match: RegExpExecArray | null = null;

	while (true) {
		match = linkPattern.exec(content);
		if (match === null) break;

		const linkText = match[1];
		if (!linkText) continue;

		const pipeIndex = linkText.indexOf("|");
		const cleanLinkText =
			pipeIndex !== -1 ? linkText.substring(0, pipeIndex) : linkText;
		links.push(cleanLinkText);
	}

	return [...new Set(links)];
}

interface LinkTargetScan {
	/** Unique link targets in first-occurrence order (embeds skipped). */
	targets: string[];
	/** Absolute doc ranges of each matched `[[...]]` span (embeds skipped). */
	positions: Array<{ from: number; to: number }>;
}

/**
 * Regex scan of a full document for wikilinks with their `[[...]]` spans.
 *
 * Target semantics mirror `extractLinksFromContent` (content between
 * `[[ ]]`, `|alias` part dropped) and empty targets are skipped like the
 * live parse/DOM collection does. Embeds (`![[...]]`) are skipped — the `!`
 * lives immediately before the matched `[[` — matching the syntax-tree
 * path, which treats them as embeds rather than links.
 */
function scanDocumentLinkTargets(doc: string): LinkTargetScan {
	const targets: string[] = [];
	const positions: Array<{ from: number; to: number }> = [];
	if (!doc) return { targets, positions };

	const seen = new Set<string>();
	const linkPattern = /\[\[([^\]]+)\]\]/g;
	let match: RegExpExecArray | null = null;

	while (true) {
		match = linkPattern.exec(doc);
		if (match === null) break;

		if (match.index > 0 && doc[match.index - 1] === "!") continue; // embed

		const linkText = match[1];
		if (!linkText) continue;

		const pipeIndex = linkText.indexOf("|");
		const cleanLinkText =
			pipeIndex !== -1 ? linkText.substring(0, pipeIndex) : linkText;
		if (!cleanLinkText || seen.has(cleanLinkText)) continue;
		seen.add(cleanLinkText);
		targets.push(cleanLinkText);
		positions.push({ from: match.index, to: match.index + match[0].length });
	}

	return { targets, positions };
}

/**
 * Pure convenience wrapper around the full-document wikilink scan: unique
 * targets in first-occurrence order, embeds (`![[...]]`) and empty targets
 * skipped, `|alias` parts dropped. Test-facing convenience only — the editor
 * repair cache calls `scanDocumentLinkTargets` directly (it also needs the
 * link spans for its changed-range gate).
 */
export function collectDocumentTargets(doc: string): string[] {
	return scanDocumentLinkTargets(doc).targets;
}

/**
 * Extract links with their occurrence counts from content.
 * Returns a Map of link text → count, sorted by count descending.
 * Links that appear more times are listed first, so they can claim
 * the most distinct palette colors during priority precomputation.
 */
function extractLinksWithCounts(content: string): Map<string, number> {
	if (!content) return new Map();

	const linkPattern = /\[\[([^\]]+)\]\]/g;
	const counts = new Map<string, number>();
	let match: RegExpExecArray | null = null;

	while (true) {
		match = linkPattern.exec(content);
		if (match === null) break;

		const linkText = match[1];
		if (!linkText) continue;

		const pipeIndex = linkText.indexOf("|");
		const cleanLinkText =
			pipeIndex !== -1 ? linkText.substring(0, pipeIndex) : linkText;
		counts.set(cleanLinkText, (counts.get(cleanLinkText) || 0) + 1);
	}

	// Sort by count descending (most frequent first)
	const sorted = new Map<string, number>();
	const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
	for (const [link, count] of entries) {
		sorted.set(link, count);
	}

	return sorted;
}

/**
 * Pre-compute colors for all links in the active file
 * This eliminates scroll lag by populating the cache before links come into view
 * 
 * Performance: Uses cooldown to prevent redundant precomputation on rapid file switches
 */
async function precomputeFileLinkColors(
	file: TFile,
	plugin: LinkColorPlugin,
): Promise<void> {
	const filePath = file.path;

	// Performance: Check cooldown to prevent redundant work
	const lastTime = lastPrecomputeTime.get(filePath) || 0;
	const now = Date.now();
	const cooldownMs = getCurrentConfig().precomputeCooldownMs;
	if (now - lastTime < cooldownMs) {
		// Skip if recently precomputed
		return;
	}

	// Skip if already precomputed this session (prevents redundant work on file switches)
	if (precomputedFiles.has(filePath)) {
		return;
	}

	const startTime = perfTracker.start("precompute");

	try {
		const content = await plugin.app.vault.cachedRead(file);
		const links = extractLinksFromContent(content);
		const isDarkMode = document.body.classList.contains("theme-dark");

		// Pre-compute colors for all links (populates textColorMap cache)
		// Peer-facing signal gate: snapshot before the run; the loop is fully
		// synchronous, so the delta below measures exactly what THIS run pinned.
		const textCacheSize = textColorMap.size;
		const indexCacheSize = linkPaletteIndexMap.size;
		for (const link of links) {
			getColor(link, plugin.settings, isDarkMode);
		}

		// Mark as precomputed and record time
		precomputedFiles.add(filePath);
		lastPrecomputeTime.set(filePath, now);

		perfTracker.end("precompute", startTime);
		// Peer-facing signal: this run may have pinned new colors into the
		// color caches; batch one revision bump for the whole run (not per
		// link). Rate-limited by the cooldown/session guards above, and
		// skipped entirely for all-cache-hit runs (an empty bump would cost
		// peers a needless map rebuild — see getColorRevision).
		if (
			textColorMap.size !== textCacheSize ||
			linkPaletteIndexMap.size !== indexCacheSize
		) {
			plugin.bumpColorRevision();
			// Peer-facing signal: the active page's colors just became
			// available — notify without touching the color revision.
			plugin.schedulePageUpdateRecolor();
		}
	} catch (error) {
		console.warn("Failed to precompute link colors:", filePath, error);
	}
}

/**
 * Pre-compute colors for links in a file, processing them by frequency.
 * Links with more occurrences are processed first, so they claim the most
 * distinct colors from the load-balancing algorithm. This is used for
 * priority files (e.g., "Chapter - *" pages) to ensure their most
 * frequently-appearing links get the best color distribution.
 * 
 * Performance: Uses cooldown to prevent redundant precomputation
 */
async function precomputeFileLinkColorsByFrequency(
	file: TFile,
	plugin: LinkColorPlugin,
): Promise<void> {
	const filePath = file.path;

	// Performance: Check cooldown to prevent redundant work
	const lastTime = lastPrecomputeTime.get(filePath) || 0;
	const now = Date.now();
	const cooldownMs = getCurrentConfig().precomputeCooldownMs;
	if (now - lastTime < cooldownMs) {
		// Skip if recently precomputed
		return;
	}

	// Skip if already precomputed (prevents redundant work on file switches)
	if (precomputedFiles.has(filePath)) {
		return;
	}

	const startTime = perfTracker.start("precomputeFrequency");

	try {
		const content = await plugin.app.vault.cachedRead(file);
		const linksWithCounts = extractLinksWithCounts(content);
		const isDarkMode = document.body.classList.contains("theme-dark");

		// Process links in order of frequency (most frequent first)
		// This gives the most-occurring links the freshest palette colors
		// Peer-facing signal gate: snapshot before the run (see
		// precomputeFileLinkColors); the loop is fully synchronous.
		const textCacheSize = textColorMap.size;
		const indexCacheSize = linkPaletteIndexMap.size;
		for (const [link] of linksWithCounts) {
			getColor(link, plugin.settings, isDarkMode);
		}

		// Mark as precomputed and record time
		precomputedFiles.add(filePath);
		lastPrecomputeTime.set(filePath, now);

		perfTracker.end("precomputeFrequency", startTime);
		// Peer-facing signal: one revision bump for the whole run (see
		// precomputeFileLinkColors) — only when the run pinned new colors.
		if (
			textColorMap.size !== textCacheSize ||
			linkPaletteIndexMap.size !== indexCacheSize
		) {
			plugin.bumpColorRevision();
			// Peer-facing signal: the active page's colors just became
			// available — notify without touching the color revision.
			plugin.schedulePageUpdateRecolor();
		}
	} catch (error) {
		console.warn("Failed to precompute link colors by frequency:", error);
	}
}

// Re-export cache snapshot helpers for backward compatibility with consumers
// that imported them directly from main.ts. The implementations live in
// color-core.ts so the public API and the renderer share the same state.
export { getTextColorMap, getColorUsageMap, getLinkPaletteIndexMap } from "./color-core";

export default class LinkColorPlugin extends Plugin {
	settings: LinkColorSettings;
	editorExtension: Extension;
	// Metadata adapter for gender indicators (indicators-adapter.ts); null
	// until onload assigns it, and every consumer uses optional chaining.
	indicatorAdapter: IndicatorAdapter | null = null;
	// Metadata adapter for missing-note (unresolved link) verdicts
	// (link-resolution-adapter.ts); null until onload assigns it, and every
	// consumer uses optional chaining.
	linkResolutionAdapter: LinkResolutionAdapter | null = null;
	// Public API object; assigned once settings are loaded.
	api?: LinkColorerApi;
	// Monotonic counter bumped whenever what getTargetColorMap() returns may
	// change: theme change via the css-change handler, every reroll path
	// through resetColorState, the hash-mode-change cache wipe in the editor
	// view update, and each color-pinning pass (precompute runs — conditionally,
	// only when the run pinned new colors; reading-view/Dataview
	// colorLinksInElement and completed-link recording during typing —
	// conditionally on cache-membership deltas). Peer plugins read
	// getColorRevision() to detect that a previously fetched color map may be
	// stale.
	private colorRevision = 0;
	// Memoized result of buildTargetColorMap() plus the revision it was built
	// at. Building is O(color-cache size), so peers that poll
	// getTargetColorMap() per keystroke must get an O(1) hit at a constant
	// revision; the size guard compares the memo against the LIVE cache size
	// (not a size recorded at build) and rebuilds instead of re-handing out a
	// map a consumer mutated or that no longer matches the caches.
	private targetColorMapMemo: Map<string, string> | null = null;
	private targetColorMapMemoRevision = -1;
	// MutationObservers for reading view / Dataview link coloring (one per preview pane)
	private readingViewObservers: MutationObserver[] = [];
	// Whether the plugin is running on Obsidian Mobile
	private isMobile: boolean;
	// Whether plugin is enabled/loaded (for scroll-wake guard).
	public enabled: boolean = true;
	// Debounce timer for mobile-optimized recoloring
	private recolorDebounceTimer: number | null = null;
	// Guard against overlapping rebuildLinkColorStats invocations
	private rebuilding = false;
	// Debounce timer for color-affecting settings changes (applyColorSettingsChange)
	private applyColorSettingsTimer: number | null = null;
	// Debounce timer for peer-facing page display-color notifications
	private pageUpdateRecolorTimer: number | null = null;
	// Sticky reason for coalesced color-settings changes: 'reroll'/'auto-reroll'
	// outrank 'settings' so a slider drag right after a shuffle cannot
	// downgrade the emitted reason.
	private pendingColorSettingsReason: 'settings' | 'reroll' | 'auto-reroll' = 'settings';

	/**
	 * Notify peer plugins that a page's recorded display colors became
	 * available or changed (debounced). Emits 'page-update' ONLY — see the
	 * PAGE_UPDATE_RECOLOR_DELAY_MS note for why this must not bump the color
	 * revision.
	 */
	schedulePageUpdateRecolor(): void {
		if (this.pageUpdateRecolorTimer !== null) {
			window.clearTimeout(this.pageUpdateRecolorTimer);
		}
		this.pageUpdateRecolorTimer = window.setTimeout(() => {
			this.pageUpdateRecolorTimer = null;
			emitRecolorEvent(this, 'page-update');
		}, PAGE_UPDATE_RECOLOR_DELAY_MS);
	}

	/**
	 * Ordered repaint for a color-affecting settings change: persist the new
	 * settings, wipe and rebuild the color state, force every repaint surface,
	 * and only THEN fire the peer-facing recolor event — so peers never read an
	 * empty or intermediate cache (the event previously fired before the CM6
	 * decorations rebuilt). Debounced: slider drags coalesce into one repaint.
	 */
	applyColorSettingsChange(reason: 'settings' | 'reroll' | 'auto-reroll' = 'settings'): void {
		// Sticky reason: the strongest reason requested since the last run wins
		// ('reroll'/'auto-reroll' outrank 'settings').
		if (reason !== 'settings') {
			this.pendingColorSettingsReason = reason;
		} else if (this.applyColorSettingsTimer === null) {
			this.pendingColorSettingsReason = 'settings';
		}
		if (this.applyColorSettingsTimer !== null) {
			window.clearTimeout(this.applyColorSettingsTimer);
		}
		this.applyColorSettingsTimer = window.setTimeout(() => {
			this.applyColorSettingsTimer = null;
			this.applyColorSettingsNow(this.pendingColorSettingsReason).catch((error) => {
				console.warn("[Link Colorer] applyColorSettingsChange failed:", error);
			});
		}, APPLY_COLOR_SETTINGS_DEBOUNCE_MS);
	}

	/** Un-debounced body of applyColorSettingsChange, in the documented order. */
	private async applyColorSettingsNow(reason: 'settings' | 'reroll' | 'auto-reroll'): Promise<void> {
		// Cancel any pending debounce: a direct call (reroll command,
		// auto-reroll) must not race a scheduled settings run into a double
		// cache reset / repaint.
		if (this.applyColorSettingsTimer !== null) {
			window.clearTimeout(this.applyColorSettingsTimer);
			this.applyColorSettingsTimer = null;
		}
		// Keep the CSS gate in step with the paint (unresolved style changes).
		this.syncUnresolvedBodyClass();
		await this.saveData(this.settings);
		this.resetColorState();
		await this.forceViewUpdate();
		emitRecolorEvent(this, reason);
	}

	/**
	 * Return the stable public API for other plugins.
	 * Before onload finishes this returns a safe null-object stub.
	 */
	getApi(): LinkColorerApi {
		return this.api ?? createStubApi();
	}

	/**
	 * Get the current link-to-color mapping.
	 * Returns a copy to prevent external modification.
	 * Performance: Converts LRU cache to regular Map.
	 */
	getLinkColorMap(): Map<string, string> {
		return getTextColorMap();
	}

	/**
	 * Get the current color usage statistics.
	 * Returns a copy to prevent external modification.
	 */
	getColorUsageStats(): Map<string, number> {
		return getColorUsageMap();
	}

	/**
	 * Zero-write color primitive for peer plugins (Phase 1 of the
	 * link-colorer ↔ various-complements color-match plan).
	 *
	 * Cache hits return the exact WCAG-conformed base color the renderer
	 * started from for this link text — matching the on-screen color whenever
	 * per-page ΔE00 collision repair did not shift the link locally on that
	 * specific page. Misses are predicted deterministically from the text
	 * hash (the conformed color Live Preview will paint first). Calls never
	 * mutate caches, usage stats, or collision statistics — the same
	 * zero-write contract as the stable public API object (getApi() /
	 * window.linkColorerApi), which this method delegates to. Returns
	 * undefined (not null) for empty/whitespace text or unloaded/disposed
	 * state, matching this method's `string | undefined` signature.
	 */
	getColorForLinkText(text: string): string | undefined {
		return this.getApi().getColorForLink(text) ?? undefined;
	}

	/**
	 * Contract version for peer plugins: which API revision this build
	 * implements, plus this build's manifest version.
	 */
	getVersion(): LinkCoreVersion {
		return { api: LINK_COLORER_API_VERSION, plugin: this.manifest.version };
	}

	/**
	 * Map of cleaned link text → rendered color for links this plugin has
	 * already colored. Bounded by the in-memory color cache; never scans the
	 * vault. Uncolored texts are absent — peers should fall back to
	 * getColorForLinkText for those.
	 *
	 * Memoized behind getColorRevision(): repeated calls at a constant
	 * revision return the SAME map instance (O(1) hit, no rebuild from the
	 * color cache), and every revision bump (theme change, reroll, or a
	 * color-pinning pass — see bumpColorRevision) rebuilds it on the next
	 * call. The hit path also compares the memo's size against the LIVE
	 * color-cache size: clears or growth that skipped a bump are caught by
	 * the size compare as a backstop. Treat the returned map as read-only:
	 * the same instance is shared with all consumers between revisions, and
	 * adding/removing entries causes the next call to return a fresh rebuild
	 * instead. Known limits of the size guard (both only cost a stale-at-const
	 * read or an extra rebuild — never a wrong color): a same-size value
	 * overwrite is not detected, and a cache holding generation duplicates or
	 * incomplete entries (built map smaller than the cache) misses on every
	 * call, i.e. rebuilds each time until the caches clear/evict.
	 */
	getTargetColorMap(): Map<string, string> {
		const revision = this.colorRevision;
		const memo = this.targetColorMapMemo;
		if (
			memo !== null &&
			this.targetColorMapMemoRevision === revision &&
			memo.size === textColorMap.size
		) {
			return memo;
		}
		const rebuilt = buildTargetColorMap();
		this.targetColorMapMemo = rebuilt;
		this.targetColorMapMemoRevision = revision;
		return rebuilt;
	}

	/**
	 * Monotonic color revision, starting at 0. Bumped on theme change
	 * (css-change handler), by resetColorState(), which every reroll path
	 * (the "Reroll Colors" command, folder-based reroll, auto-reroll) flows
	 * through, and by color-pinning passes, each batched to at most one bump
	 * per top-level operation: precompute runs (only when the run pinned new
	 * colors — an all-cache-hit run would otherwise force peers to rebuild
	 * their map for nothing), reading view/Dataview link coloring, and
	 * completed-link recording during typing (each conditional on actual
	 * cache-membership change, i.e. LRU size deltas). Peers
	 * rebuild caches when the number changes.
	 */
	getColorRevision(): number {
		return this.colorRevision;
	}

	/**
	 * Increment the color revision (see getColorRevision). Called by the
	 * mutation sites listed there, including the module-level pinning paths
	 * in this file; bump at most once per top-level operation (one bump for a
	 * whole precompute run, not per link).
	 */
	bumpColorRevision(): void {
		this.colorRevision++;
	}

	/**
	 * Detect vault size and apply appropriate performance settings.
	 * Automatically adjusts cache sizes and throttling based on vault complexity.
	 */
	private async detectAndApplyVaultSizeSettings(): Promise<void> {
		try {
			// Get all markdown files in vault
			const files = this.app.vault.getMarkdownFiles();
			const noteCount = files.length;

			// Detect vault size tier
			const tier = getVaultSizeTier(noteCount);
			
			// Apply performance configuration
			updatePerformanceConfig(tier);
			
			// Update cache and set sizes with new limits
			const config = getCurrentConfig();
			resizeColorCaches(config.maxCacheSize);
			openedFiles = new LimitedSet<string>(config.maxOpenedFiles);
			precomputedFiles = new LimitedSet<string>(config.maxPrecomputedFiles);

			console.log(
				`[Link Colorer] Vault detected: ${noteCount} notes, tier: ${getTierDisplayName(tier)}, ` +
				`cache: ${config.maxCacheSize}, debounce: ${config.fileSwitchDebounceMs}ms`
			);
		} catch (error) {
			// Fallback to medium settings if detection fails
			console.warn("[Link Colorer] Failed to detect vault size, using defaults", error);
			updatePerformanceConfig('medium');
		}
	}

	async onload() {
		// Self-heal instance reuse: a prior onunload() may have left this
		// instance flagged disabled.
		this.enabled = true;
		await this.loadSettings();

		// --- Public API (shared with window so other plugins can poll) ---
		this.api = createPublicApi(this);
		(window as typeof window & { linkColorerApi?: LinkColorerApi }).linkColorerApi = this.api;

		// --- Mobile detection ---
		this.isMobile = (this.app as any).isMobile ?? false;
		
		// --- Vault size detection for auto-performance tuning ---
		await this.detectAndApplyVaultSizeSettings();
		
		// Debug logging for mobile diagnostics
		if (this.isMobile) {
			console.log("[Link Colorer] Running on mobile platform");
		}

		this.addSettingTab(new LinkColorSettingTab(this.app, this));

		// --- Gender indicators: metadata adapter + managed glyph style tag ---
		// Constructed BEFORE the editor extension registers: buildDecorations
		// resolves the owning file via indicatorAdapter.sourcePathFromView, so
		// startup views building decorations must not hit a null adapter and
		// fall through to active-file recording.
		this.indicatorAdapter = new IndicatorAdapter(this);
		this.indicatorAdapter.attach();
		this.indicatorAdapter.syncSettings();

		// --- Missing notes: link-resolution adapter + CSS body gate ---
		// Constructed BEFORE the editor extension registers: buildDecorations
		// resolves verdicts through it, so startup views must not hit a null
		// adapter and paint every link as "unknown" forever.
		this.linkResolutionAdapter = new LinkResolutionAdapter(this);
		this.linkResolutionAdapter.attach();
		this.syncUnresolvedBodyClass();

		this.editorExtension = createLinkColorExtension(this, this.isMobile);
		this.registerEditorExtension(this.editorExtension);

		// --- Command: Show Link Collision Statistics ---
		this.addCommand({
			id: "show-link-collision-stats",
			name: "Show Link Collision Statistics",
			callback: () => {
				new CollisionModal(this.app, this).open();
			},
		});

		// --- Command: Reroll Colors ---
		this.addCommand({
			id: "reroll-colors",
			name: "Reroll Colors",
			icon: "dices",
			callback: async () => {
				const newSeed = Math.floor(Math.random() * 100000) + 1;
				this.settings.customSeed = newSeed;
				// Ordered repaint: the peer-facing event fires only after the
				// caches repopulated (previously it fired while they were empty).
				await this.applyColorSettingsNow('reroll');
			},
		});

		// --- Reading view link coloring (covers Dataview tables too) ---
		// Use MarkdownPostProcessor for initial rendering of each section
		this.registerMarkdownPostProcessor((el, ctx) => {
			colorLinksInElement(el, this.settings, this, ctx.sourcePath);
		});

		// Also observe the active preview panes for dynamic updates (Dataview, etc.)
		this.setupReadingViewObservers();

		// Re-observe when layout changes (new panes opened, etc.)
		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				this.setupReadingViewObservers();
				// On mobile, layout changes can also mean the view switched
				// between source and reading mode — recolor to catch any new content
				if (this.isMobile) {
					this.recolorAllReadingViews();
				}
			}),
		);

		// On mobile, also handle window resize (orientation change, keyboard toggle)
		// Re-observe and recolor since the layout may have changed
		if (this.isMobile) {
			this.registerDomEvent(window, "resize", () => {
				// Debounce resize events
				if (this.recolorDebounceTimer !== null) {
					window.clearTimeout(this.recolorDebounceTimer);
				}
				const delay = getCurrentConfig().mobileDebounceMs;
				this.recolorDebounceTimer = window.setTimeout(() => {
					this.setupReadingViewObservers();
					this.recolorAllReadingViews();
					this.recolorDebounceTimer = null;
				}, delay);
			});
		}

		// Re-color reading view links when active leaf changes (new file opened)
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				// On mobile, use debouncing to avoid excessive recoloring during
				// rapid navigation (swipe gestures, etc.)
				// Performance: Use configurable debounce delays from performance-config
				const config = getCurrentConfig();
				const delay = this.isMobile ? config.mobileDebounceMs : config.fileSwitchDebounceMs;
				if (this.recolorDebounceTimer !== null) {
					window.clearTimeout(this.recolorDebounceTimer);
				}
				this.recolorDebounceTimer = window.setTimeout(() => {
					this.recolorAllReadingViews();
					this.recolorDebounceTimer = null;
				}, delay);
			}),
		);

		this.registerEvent(
			this.app.workspace.on("css-change", async () => {
				// Bug 5: Increment dark mode revision to invalidate color cache
				incrementDarkModeRevision();
				// Peer-facing signal: the theme change may recolor every link
				this.bumpColorRevision();
				// Clear caches so colors are recalculated with the new theme
				textColorMap.clear();
				linkPaletteIndexMap.clear();
				resetPageRepairState();
				clearPageColors();
				this.indicatorAdapter?.resetState();
				// Clear precomputed files so they'll be recomputed with new theme colors
				precomputedFiles.clear();
				// Also drop the cooldown timestamps: without this, a theme switch
				// inside the precompute cooldown makes precomputeFileLinkColors
				// return early and the 'theme' recolor event fire on an empty cache.
				lastPrecomputeTime.clear();
				// Precompute colors for the current active file with new theme
				// Performance: Properly await async operation to avoid race conditions
				const activeFile = this.app.workspace.getActiveFile();
				if (activeFile) {
					await precomputeFileLinkColors(activeFile, this);
				}
				this.app.workspace.updateOptions();
				// Re-color reading view links with new theme
				this.recolorAllReadingViews();
				// Peer-facing push: theme change may recolor every link.
				emitRecolorEvent(this, 'theme');
			}),
		);

		// Handle file changes with folder-based re-roll and pre-processing
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", async (leaf) => {
				if (!leaf) return;

				const view = leaf.view;
				// Check if this is a file view with a file
				const file = 'file' in view ? (view as any).file : null;
				if (!file) return;

				const newParentPath = file.parent?.path ?? null;
				const parentChanged = newParentPath !== currentParentFolderPath;
				const filePath = file.path;
				const isNewFile = !openedFiles.has(filePath);

				// OPTION 1: Folder-based re-roll
				// Re-roll when parent folder changes AND a new file is opened
				// (not when switching between already-open tabs)
				// Peer-facing signal moved below the precompute passes: the event
				// previously fired while the caches were still empty.
				let didReroll = false;
				if (this.settings.rerollOnFileChange && parentChanged && isNewFile) {
					// Generate a new random seed
					const newSeed = Math.floor(Math.random() * 100000) + 1;
					this.settings.customSeed = newSeed;
					// Clear the color cache so new colors are generated
					this.resetColorState();
					// Update tracked folder
					currentParentFolderPath = newParentPath;
					// Mark file as opened (after reset, since reset clears openedFiles)
					openedFiles.add(filePath);
					didReroll = true;

					// Prioritize Chapter-prefixed files first for best color distribution
					await this.priorityPrecompute();
				} else {
					// No reset needed, just mark file as opened
					openedFiles.add(filePath);
				}

				// Bug fix: Always update currentParentFolderPath, not just on re-roll.
				// This ensures folder tracking stays accurate even when rerollOnFileChange is false.
				// When disabled, we still need to track where we are so that if the user later
				// enables rerollOnFileChange, it will correctly detect folder changes.
				if (currentParentFolderPath !== newParentPath) {
					currentParentFolderPath = newParentPath;
				}

				// OPTION 2: Pre-process links for smooth scrolling
				// Pre-compute colors for all links in the new file before user scrolls
				// (priorityPrecompute already handles some files, but this ensures
				// the active file is always precomputed even if no re-roll occurred)
				await precomputeFileLinkColors(file, this);

				// Deferred peer-facing signal (race fix): fires only now that the
				// precompute passes have repopulated the caches.
				if (didReroll) {
					emitRecolorEvent(this, 'reroll');
				}

				// OPTION 3: Auto-reroll when too many links share same color
				// Performance: Throttled to only check every N file switches
				if (this.settings.autoRerollThreshold > 0) {
					fileSwitchesSinceLastRerollCheck++;
					const checkFrequency = getCurrentConfig().autoRerollCheckFrequency;
					if (fileSwitchesSinceLastRerollCheck >= checkFrequency) {
						await this.checkAndAutoReroll();
						fileSwitchesSinceLastRerollCheck = 0;
					}
				}
			}),
		);

		// Pre-compute colors for initially active file
		const initialFile = this.app.workspace.getActiveFile();
		if (initialFile) {
			currentParentFolderPath = initialFile.parent?.path ?? null;
			openedFiles.add(initialFile.path);
			await precomputeFileLinkColors(initialFile, this);
		}
	}

	/**
	 * Check if color distribution is poor and auto-reroll if needed.
	 * Auto-reroll triggers when the same color is assigned to more than
	 * the threshold percentage of unique links.
	 * 
	 * Performance: Only runs every N file switches (throttled)
	 */
	async checkAndAutoReroll(): Promise<boolean> {
		const threshold = this.settings.autoRerollThreshold;
		if (threshold <= 0) return false;

		// Performance: Skip if too few links (meaningless statistics)
		const config = getCurrentConfig();
		const totalLinks = textColorMap.size;
		if (totalLinks < config.autoRerollMinLinks) return false;

		// Count color distribution
		const colorCounts = new Map<string, number>();

		// Performance: Use LRU cache entries() iterator
		for (const [, color] of textColorMap.entries()) {
			colorCounts.set(color, (colorCounts.get(color) || 0) + 1);
		}

		// Find the most used color
		let maxCount = 0;
		let maxColor = "";
		for (const [color, count] of colorCounts.entries()) {
			if (count > maxCount) {
				maxCount = count;
				maxColor = color;
			}
		}

		// Calculate percentage
		const percentage = (maxCount / totalLinks) * 100;

		// Auto-reroll if exceeded threshold
		if (percentage >= threshold) {
			console.log(`Link Colorer: Auto-reroll triggered - ${maxColor} used for ${maxCount}/${totalLinks} links (${percentage.toFixed(1)}%, threshold: ${threshold}%)`);
			
			const newSeed = Math.floor(Math.random() * 100000) + 1;
			this.settings.customSeed = newSeed;
			await this.applyColorSettingsNow('auto-reroll');
			return true;
		}

		return false;
	}

	onunload() {
		// Mark plugin as disabled so in-flight mobile wake timers bail out.
		this.enabled = false;
		// Disconnect all MutationObservers
		this.disconnectReadingViewObservers();
		// Clear any pending debounce timers
		if (this.recolorDebounceTimer !== null) {
			window.clearTimeout(this.recolorDebounceTimer);
			this.recolorDebounceTimer = null;
		}
		if (this.applyColorSettingsTimer !== null) {
			window.clearTimeout(this.applyColorSettingsTimer);
			this.applyColorSettingsTimer = null;
		}
		if (this.pageUpdateRecolorTimer !== null) {
			window.clearTimeout(this.pageUpdateRecolorTimer);
			this.pageUpdateRecolorTimer = null;
		}
		// Remove the public API from window so other plugins know we're gone.
		// Hot-reload safety: guard against a different plugin owning the property.
		const win = window as typeof window & { linkColorerApi?: LinkColorerApi };
		if (win.linkColorerApi === this.api) {
			delete win.linkColorerApi;
		}
		if (this.api) {
			disposeApi(this.api);
		}
		this.api = undefined;
		// Bug 9: Clear all module-level state on unload to prevent stale
		// data from persisting across hot-reloads
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetPageRepairState();
		clearPageColors();
		this.indicatorAdapter?.dispose();
		this.indicatorAdapter = null;
		this.linkResolutionAdapter?.dispose();
		this.linkResolutionAdapter = null;
		// Lift the CSS gate: the body class is no longer plugin-managed.
		this.syncUnresolvedBodyClass(false);
		precomputedFiles.clear();
		openedFiles.clear();
		lastPrecomputeTime.clear();
		currentParentFolderPath = null;
		resetDarkModeRevision();
		fileSwitchesSinceLastRerollCheck = 0;
	}

	/**
	 * Set up MutationObservers on all markdown preview panes.
	 * This covers reading view and Dataview tables that render dynamically.
	 * On mobile, the layout is single-pane — we still query MarkdownView
	 * leaves the same way, but there's typically only one leaf.
	 */
	private setupReadingViewObservers() {
		// Disconnect existing observers first to avoid duplicates
		this.disconnectReadingViewObservers();

		// Find all markdown preview view containers
		this.app.workspace.iterateRootLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				// Owning file for indicator link resolution (may be null while
				// the view loads).
				const sourcePath = leaf.view.file?.path ?? null;
				// The preview container is available via view.containerEl
				const previewEl = leaf.view.containerEl.querySelector(
					".markdown-preview-view",
				);
				if (previewEl) {
					const observer = observeLinksInContainer(
						previewEl as HTMLElement,
						this,
						sourcePath,
						true, // markers apply in reading containers
						true, // whole-pane Reading-View pass — record page colors
						leaf.view,
					);
					this.readingViewObservers.push(observer);
				}

				// Also observe the source mode container for Live Preview
				// On mobile, this is the primary view mode
				const sourceEl = leaf.view.containerEl.querySelector(
					".markdown-source-view",
				);
				if (sourceEl) {
					const observer = observeLinksInContainer(
						sourceEl as HTMLElement,
						this,
						sourcePath,
						false, // colors only: CM6 decorations own LP/source markers
					);
					this.readingViewObservers.push(observer);
				}

				// On mobile in reading mode, also observe the entire view container
				// as mobile may render content differently than desktop
				if (this.isMobile) {
					const contentEl = leaf.view.containerEl.querySelector(
						".markdown-reading-view",
					);
					if (contentEl) {
						const observer = observeLinksInContainer(
							contentEl as HTMLElement,
							this,
							sourcePath,
							true,
							true,
							leaf.view,
						);
						this.readingViewObservers.push(observer);
					}
				}
			}
		});
	}

	/**
	 * Disconnect all active MutationObservers for reading view.
	 */
	private disconnectReadingViewObservers() {
		for (const observer of this.readingViewObservers) {
			observer.disconnect();
		}
		this.readingViewObservers = [];
	}

	/**
	 * Re-apply colors to all reading view link elements.
	 * Called when settings change, theme changes, or active file changes.
	 * On mobile, includes additional selectors for mobile-specific rendering.
	 */
	private recolorAllReadingViews() {
		this.app.workspace.iterateRootLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				// Owning file for indicator link resolution (may be null while
				// the view loads).
				const sourcePath = leaf.view.file?.path ?? null;
				const previewEl = leaf.view.containerEl.querySelector(
					".markdown-preview-view",
				);
				// Whole-pane Reading-View preview pass — record page colors only
				// while the leaf actually shows Reading view.
				const recordPage = leaf.view.getMode() === "preview";
				if (previewEl) {
					colorLinksInElement(previewEl as HTMLElement, this.settings, this, sourcePath, true, recordPage);
				}
				const sourceEl = leaf.view.containerEl.querySelector(
					".markdown-source-view",
				);
				if (sourceEl) {
					colorLinksInElement(sourceEl as HTMLElement, this.settings, this, sourcePath, false);
				}

				// Mobile-specific: also recolor the reading view container
				if (this.isMobile) {
					const readingEl = leaf.view.containerEl.querySelector(
						".markdown-reading-view",
					);
					if (readingEl) {
						colorLinksInElement(readingEl as HTMLElement, this.settings, this, sourcePath, true, recordPage);
					}
				}
			}
		});
	}

	async loadSettings() {
		const loaded = (await this.loadData()) as Partial<LinkColorSettings> ?? {};
		// Bug 11: Remove stale keys from older versions of the plugin
		const staleKeys = ["saturation", "lightness"] as const;
		for (const key of staleKeys) {
			if (key in loaded) {
				delete (loaded as any)[key];
			}
		}
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			loaded,
		) as LinkColorSettings;
	}

	async saveSettings(reason: 'settings' | 'reroll' | 'auto-reroll' = 'settings') {
		await this.saveData(this.settings);
		this.app.workspace.updateOptions();
		// Re-color reading view links when settings change
		this.recolorAllReadingViews();
		// Sync the indicator style tag / wipe stale indicator caches
		this.indicatorAdapter?.syncSettings();
		// Keep the unresolved-mute CSS body gate in step with the settings
		this.syncUnresolvedBodyClass();
		emitRecolorEvent(this, reason);
	}

	// Reset all color tracking
	resetColorState() {
		textColorMap.clear();
		colorUsageMap.clear();
		linkPaletteIndexMap.clear();
		resetPageRepairState();
		clearPageColors();
		this.indicatorAdapter?.resetState();
		precomputedFiles.clear();
		// Clear precompute cooldown tracking
		lastPrecomputeTime.clear();
		// Note: Don't clear openedFiles - we want to remember which files
		// have been opened even after color reset, to distinguish between
		// "new files" and "switching between already-open tabs"
		// Bump the paint generation: every live view instance rebuilds once on
		// its next update, even when the seed is unchanged ("Reset color cache"
		// button). Reroll callers pass through here too and also change the
		// seed, so the generation bump is their forced-rebuild signal as well.
		colorResetGeneration++;
		// Keep per-instance hash mode tracking at its current value.
		// After a reroll, the caches are empty and will be repopulated by priorityPrecompute / view update.
		// If instances reset their lastKnownHashMode to null, the next CM6 ViewPlugin update would see
		// hashModeChanged=true and clear the freshly repopulated textColorMap again, leaving
		// collision statistics empty while links are still colored.
		// Reset auto-reroll check counter
		fileSwitchesSinceLastRerollCheck = 0;
		// Peer-facing signal: colors for existing links may change after a
		// reset. Covers all reroll callers (reroll command, folder-based
		// reroll, auto-reroll), so no separate bump is needed there.
		this.bumpColorRevision();
		console.log("Color state reset");
	}

	/**
	 * Pre-compute link colors for priority files before other open tabs.
	 * Files whose names start with the priorityFilePrefix are processed first,
	 * giving them the best color distribution from the load-balancing algorithm.
	 * Within priority files, links with more occurrences are processed first,
	 * so the most frequent links claim the most distinct colors.
	 * 
	 * Performance: Processes files in parallel batches to avoid blocking
	 */
	async priorityPrecompute() {
		const prefix = this.settings.priorityFilePrefix?.trim();
		if (!prefix) return;

		const priorityFiles: TFile[] = [];
		const otherFiles: TFile[] = [];

		// Collect all open markdown files, splitting into priority and other
		this.app.workspace.iterateRootLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				const file = leaf.view.file;
				if (file) {
					const basename = file.basename;
					if (basename.startsWith(prefix)) {
						priorityFiles.push(file);
					} else {
						otherFiles.push(file);
					}
				}
			}
		});

		// Performance: Process files in parallel batches
		// to avoid blocking when many tabs are open
		const config = getCurrentConfig();
		const batchSize = config.maxConcurrentPrecomputes;
		
		const processBatch = async (files: TFile[], useFrequency: boolean) => {
			for (let i = 0; i < files.length; i += batchSize) {
				const batch = files.slice(i, i + batchSize);
				await Promise.all(
					batch.map(file => 
						useFrequency 
							? precomputeFileLinkColorsByFrequency(file, this)
							: precomputeFileLinkColors(file, this)
					)
				);
			}
		};

		// Priority files get frequency-based ordering
		await processBatch(priorityFiles, true);
		
		// Other files get standard precomputation
		await processBatch(otherFiles, false);
	}

	// Force all open markdown views to re-render their decorations.
	// Full-flag routine: used by settings changes and the reroll paths, which
	// need every repaint surface (see refreshViews for the split).
	async forceViewUpdate() {
		await this.refreshViews({
			dispatch: true,
			reconfigure: true,
			recolorReading: true,
			reobserve: true,
		});
	}

	/**
	 * Repaint routine with per-surface flags.
	 *
	 * - `dispatch`: empty transaction into every open markdown editor so its
	 *   CM6 ViewPlugin update() runs (per-instance paint tracking decides
	 *   whether decorations rebuild).
	 * - `reconfigure`: workspace.updateOptions() re-applies editor extensions.
	 *   "Fairly expensive" per the Obsidian typings — not called frequently.
	 * - `recolorReading`: full-container reading-view/link color pass.
	 * - `reobserve`: tear down and rebuild the reading-view MutationObservers
	 *   (each creation runs an immediate full pass — avoid on routine refreshes).
	 *
	 * The indicator backfill/metadata waves run with `reconfigure` and
	 * `reobserve` OFF: async data landing must not reconfigure every editor or
	 * reconnect every observer (whole-app repaint that fights scrolling).
	 */
	private async refreshViews(flags: {
		dispatch: boolean;
		reconfigure: boolean;
		recolorReading: boolean;
		reobserve: boolean;
	}) {
		// Pre-compute priority files first so they get the best color distribution
		await this.priorityPrecompute();

		// priorityPrecompute() covers open leaves in the ROOT workspace only:
		// popout-window views are skipped there. Pin the active file's colors
		// unconditionally so repaints and the peer-facing recolor event always
		// see a populated cache (precomputeFileLinkColors dedupes via
		// precomputedFiles + cooldown, so repeat calls are cheap).
		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile) {
			await precomputeFileLinkColors(activeFile, this);
		}

		if (flags.dispatch) {
			// Nudge every open CodeMirror editor with an empty transaction. It
			// carries no changes, but it reaches the plugin's ViewPlugin update() on
			// both desktop and mobile; per-instance paint tracking there decides
			// whether decorations rebuild. iterateAllLeaves (not iterateRootLeaves)
			// so popout-window views repaint too — the instanceof check filters
			// non-markdown leaves.
			this.app.workspace.iterateAllLeaves((leaf) => {
				if (leaf.view instanceof MarkdownView) {
					// @ts-expect-error - editor.cm is internal but available on desktop
					const view = leaf.view.editor?.cm as EditorView | undefined;
					if (view) {
						view.dispatch({});
					}
				}
			});
		}

		if (flags.reconfigure) {
			// This is the safe, cross-platform way to trigger a re-render
			// of the CodeMirror extensions. Works on both desktop and mobile.
			this.app.workspace.updateOptions();
		}

		if (flags.recolorReading) {
			// Re-color reading view links
			this.recolorAllReadingViews();
		}

		if (flags.reobserve) {
			// Re-setup observers in case dynamic content changed
			this.setupReadingViewObservers();
		}
	}

	/**
	 * Indicator adapter hook: async backfills call this (debounced) when
	 * gender data lands, so both renderers rebuild with new marker classes.
	 * Routine refresh: no workspace reconfiguration, no observer churn.
	 */
	refreshIndicators(): void {
		void this.refreshViews({
			dispatch: true,
			reconfigure: false,
			recolorReading: true,
			reobserve: false,
		});
	}

	/**
	 * Link-resolution adapter hook: vault/metadata index changes call this
	 * (debounced in the adapter) so both renderers repaint with fresh
	 * verdicts. Same routine refresh as refreshIndicators: no workspace
	 * reconfiguration, no observer churn.
	 */
	refreshLinkResolution(): void {
		void this.refreshViews({
			dispatch: true,
			reconfigure: false,
			recolorReading: true,
			reobserve: false,
		});
	}

	/**
	 * Body-class gate for the unresolved-mute CSS (styles.css): Obsidian's
	 * own .is-unresolved opacity is suppressed only while OUR muting is
	 * active ('muted' styles). Mirrors the indicator adapter's guarded
	 * body-style sync — vitest stubs have no usable DOM classList.
	 */
	private syncUnresolvedBodyClass(enabled = true): void {
		const muted =
			enabled &&
			(this.settings.unresolvedStyle === "muted" ||
				this.settings.unresolvedStyle === "muted+marked");
		const classList =
			typeof document === "undefined" ? undefined : document.body?.classList;
		if (!classList || typeof classList.toggle !== "function") return;
		classList.toggle("lc-unresolved-muted", muted);
	}

	/**
	 * Rebuild collision statistics from the current open workspace state.
	 * Bypasses precomputed-file sticky guards and the precompute cooldown so
	 * the modal can recover after cache wipes.
	 */
	async rebuildLinkColorStats(): Promise<void> {
		if (this.rebuilding) return;
		this.rebuilding = true;
		try {
			// Deliberately do NOT clear textColorMap, linkPaletteIndexMap, or
			// colorUsageMap here. Recomputation reuses load-balancing state, so
			// recovered colors may shift slightly after a cache wipe/desync —
			// that is intended recovery behavior.
			precomputedFiles.clear();
			lastPrecomputeTime.clear();
			await this.priorityPrecompute();
			this.recolorAllReadingViews();
			console.log(
				`[Link Colorer] Rebuilt collision stats: ${textColorMap.size} colors, ` +
				`${linkPaletteIndexMap.size} palette indices`,
			);
		} finally {
			this.rebuilding = false;
		}
	}
}

/**
 * Repair cache entry for one editor view instance: the repaired display
 * colors computed over the full document target set, plus the `[[...]]`
 * spans they were computed from (doc-edit staleness gate) and the cache key
 * (every non-doc input that can change the map).
 */
interface RepairMapCacheEntry {
	key: string;
	colors: Map<string, string>;
	/** Absolute doc ranges of the scanned `[[...]]` spans; null = unknown (forces recompute). */
	linkPositions: Array<{ from: number; to: number }> | null;
}

/** Stable identity for a repair-colors map: everything except doc content. */
function buildRepairCacheKey(
	docLength: number,
	seed: number,
	hashMode: HashMode,
	colorRevision: number,
	isDarkMode: boolean,
	repairEnabled: boolean,
	repairThreshold: number,
	hueShiftMax: number,
	lightnessShiftMax: number,
	contrastEnforced: boolean,
	minContrastRatio: number,
	resolutionRevision: number,
	unresolvedStyle: LinkColorSettings["unresolvedStyle"],
	unresolvedMuteStrength: number,
): string {
	return `${docLength}|${seed}|${hashMode}|${colorRevision}|${isDarkMode ? "dark" : "light"}|${repairEnabled}|${repairThreshold}|${hueShiftMax}|${lightnessShiftMax}|${contrastEnforced}|${minContrastRatio}|${resolutionRevision}|${unresolvedStyle}|${unresolvedMuteStrength}`;
}

/**
 * Content equality for decoration sets: same ranges (both were built in
 * document order by RangeSetBuilder) and Decoration.eq values.
 *
 * This mirrors the regime CM6 itself uses to decide whether an existing mark
 * node can be kept: `MarkDecoration.eq` compares the mark's tagName and
 * attribute VALUES (`attrsEq`), so two marks are equal only when their
 * rendered content — inline style color, classes — is identical. Flagless
 * rebuilds therefore keep the previous DecorationSet (and its mark DOM
 * nodes) until a real content change replaces them.
 */
function decorationsEquivalent(a: DecorationSet, b: DecorationSet): boolean {
	if (a.size !== b.size) return false;
	const iterA = a.iter();
	const iterB = b.iter();
	while (iterA.value) {
		if (
			!iterB.value ||
			iterA.from !== iterB.from ||
			iterA.to !== iterB.to ||
			!iterA.value.eq(iterB.value)
		) {
			return false;
		}
		iterA.next();
		iterB.next();
	}
	return !iterB.value;
}

/**
 * The CM6 ViewPlugin state class for link coloring, factored out of
 * createLinkColorExtension (body unchanged) so tests can drive update() with
 * a fake view and no DOM.
 */
export function createLinkColorViewClass(
	plugin: LinkColorPlugin,
	isMobile: boolean,
) {
	return class {
			decorations: DecorationSet;
			private parseRetryTimer: number | null = null;
			private parseRetries = 0;
			private deferredRebuildTimer: number | null = null;
			private deferredRebuildGeneration = 0;
			private scrollWakeTimer: number | null = null;
			private lastWakeDispatchAt = 0;
			// Remaining flagless nudges in the current scroll-settle burst.
			private wakeNudgesRemaining = 0;
			// Per-instance paint tracking: the values this instance last painted
			// with. Module-level sentinels were consumed by the first view's
			// update(), leaving every other view stale until a real transaction.
			private lastKnownSeed: number = -1;
			private lastKnownHashMode: HashMode | null = null;
			private lastKnownIndicatorRevision: number = -1;
			private lastKnownResolutionRevision: number = -1;
			private lastKnownResetGeneration: number = -1;
			// Repair cache: repaired display colors computed once over the full
			// document target set, keyed by every input that can change them.
			// Viewport/focus/tree-only rebuilds reuse it so repaired shades do
			// not flip while scrolling; link positions guard doc edits against
			// stale reuse. See scanDocumentLinkTargets/buildRepairCacheKey.
			private repairMapCache: RepairMapCacheEntry | null = null;

			constructor(view: EditorView) {
				this.decorations = this.buildDecorations(view, null);
				// Debug: Log initial decoration creation on mobile
				if (isMobile) {
					console.log("[Link Colorer] ViewPlugin constructor - Initial decorations created");
				}
				this.scheduleParseRetry(view);
			}

			update(update: ViewUpdate) {
				// Check if the seed changed (settings were updated)
				const currentSeed = plugin.settings.customSeed;
				const seedChanged = this.lastKnownSeed !== currentSeed;
				// Check if hash mode changed (requires cache invalidation)
				const currentHashMode = plugin.settings.hashMode;
				const hashModeChanged = this.lastKnownHashMode !== currentHashMode;
				// Check if the indicator revision changed: async gender backfills
				// bump it and refreshIndicators() dispatches a flagless `{}` — the
				// only rebuild signal in that update is this revision term.
				const currentIndicatorRevision = getIndicatorRevision();
				const indicatorRevisionChanged =
					this.lastKnownIndicatorRevision !== currentIndicatorRevision;
				// Same for the resolution revision: vault/metadata index changes
				// bump it and refreshLinkResolution() dispatches a flagless `{}`.
				const currentResolutionRevision = getResolutionRevision();
				const resolutionRevisionChanged =
					this.lastKnownResolutionRevision !== currentResolutionRevision;
				// A resetColorState() run (reroll, "Reset color cache") bumps the
				// paint generation; each instance rebuilds exactly once per bump.
				const resetGenerationChanged =
					colorResetGeneration !== this.lastKnownResetGeneration;
				
				// Clear cache when hash mode changes to ensure colors update immediately.
				// Every stale instance sees hashModeChanged until it repaints, so the
				// module-level wipedHashMode guard runs the wipe and its revision
				// bump once per mode value, not once per view.
				if (hashModeChanged && wipedHashMode !== currentHashMode) {
					wipedHashMode = currentHashMode;
					textColorMap.clear();
					linkPaletteIndexMap.clear();
					colorUsageMap.clear();
					resetPageRepairState();
					clearPageColors();
					plugin.indicatorAdapter?.resetState();
					decorationMemo.clear();
					// Peer-facing signal: the caches were wiped on this update, so
					// previously fetched color maps (and the memo behind
					// getTargetColorMap) must be rebuilt.
					plugin.bumpColorRevision();
				}
				
				// Rebuild decorations on any change that could affect rendering.
				// On mobile, `focusChanged` is important because the editor may
				// lose and regain focus during swipe gestures, keyboard toggles, etc.
				// `treeChanged`: the background parser finished/advanced without any
				// transaction (docChanged/viewportChanged both false when it does),
				// so decorations built against a partial tree would otherwise never
				// refresh. Evaluated lazily: only pay the two syntaxTree() calls
				// when none of the primary signals already force a rebuild.
				const primaryRebuild =
					update.docChanged ||
					update.viewportChanged ||
					seedChanged ||
					hashModeChanged ||
					indicatorRevisionChanged ||
					resolutionRevisionChanged ||
					resetGenerationChanged ||
					update.focusChanged;
				const treeChanged = primaryRebuild
					? false
					: syntaxTree(update.startState) !== syntaxTree(update.state);
				const shouldRebuild = primaryRebuild || treeChanged;

				// Defer async-data (indicator backfill / resolution) rebuilds that
				// would force a synchronous full-doc rescan off the paint path.
				// Keep everything load-bearing (doc/viewport/seed/focus/hashMode/
				// resetGeneration) synchronous. A coincident tree advance is
				// absorbed into the fire-time build: treeChanged is forced false
				// whenever primaryRebuild is true, and the fire paints against
				// the fresher tree, so there is no need to drop deferral for it.
				const asyncDataOnlyRebuild =
					(indicatorRevisionChanged || resolutionRevisionChanged) &&
					!update.docChanged &&
					!update.viewportChanged &&
					!seedChanged &&
					!hashModeChanged &&
					!resetGenerationChanged &&
					!update.focusChanged;
				let deferRescan = false;
				if (asyncDataOnlyRebuild) {
					const cached = this.repairMapCache;
					const candidateKey = buildRepairCacheKey(
						update.view.state.doc.length,
						plugin.settings.customSeed,
						plugin.settings.hashMode,
						plugin.getColorRevision(),
						document.body.classList.contains("theme-dark"),
						plugin.settings.pageCollisionRepair,
						plugin.settings.repairDeltaEThreshold,
						plugin.settings.repairHueShiftMax,
						plugin.settings.repairLightnessShiftMax,
						plugin.settings.enforceContrast,
						plugin.settings.minContrastRatio,
						currentResolutionRevision,
						plugin.settings.unresolvedStyle,
						plugin.settings.unresolvedMuteStrength,
					);
					if (!cached || cached.key !== candidateKey) {
						deferRescan = true;
					}
				}

				if (shouldRebuild) {
					// Coalesce, don't re-arm: while an indicator-only deferral is
					// pending, lastKnown stays stale, so EVERY update re-enters
					// here with the same mismatch; cancelling + re-arming per
					// update made weak traffic (selection moves, peer flagless
					// dispatches) postpone the repaint indefinitely. A stronger
					// rebuild (doc/viewport/focus/...) supersedes.
					if (
						this.deferredRebuildTimer !== null &&
						!deferRescan
					) {
						window.clearTimeout(this.deferredRebuildTimer);
						this.deferredRebuildTimer = null;
						this.deferredRebuildGeneration++;
					}
					if (deferRescan) {
						// Keep the previous DecorationSet and schedule one deferred
						// rescan + dispatch off the paint path.
						if (this.deferredRebuildTimer === null) {
							this.deferredRebuildGeneration++;
							const generation = this.deferredRebuildGeneration;
							const capturedView = update.view;
							this.deferredRebuildTimer = window.setTimeout(
								() =>
									this.runDeferredRebuild(
										capturedView,
										generation,
									),
								DEFERRED_REBUILD_DELAY_MS,
							);
						}
					} else {
						const next = this.buildDecorations(update.view, update);
						// Decoration churn guard: when a rebuild produced equivalent
						// content (no-op signals like focusChanged or an absorbed tree
						// advance), keep the PREVIOUS DecorationSet instance — CM6 then
						// reuses the existing mark nodes instead of replacing them
						// under the scroll anchor. Doc changes always replace.
						// (Equality is decorationsEquivalent's Decoration.eq compare —
						// the same tagName + attribute-VALUES check CM6 applies for
						// mark DOM-node reuse.)
						if (update.docChanged || !decorationsEquivalent(next, this.decorations)) {
							this.decorations = next;
						}
					}
					// Debug: Log decoration rebuild on mobile
					if (isMobile && update.docChanged) {
						console.log("[Link Colorer] ViewPlugin update - Rebuilt decorations due to:", {
							docChanged: update.docChanged,
							viewportChanged: update.viewportChanged,
							focusChanged: update.focusChanged,
							seedChanged,
							hashModeChanged
						});
					}
				}
				
				// Per-instance paint tracking is written at the build site
				// (buildDecorations): only a build actually paints with new
				// values, and constructor, update(), and parse-retry builds all
				// flow through there.

				// Scroll-idle wake-up: repeated flagless nudges complete the
				// native link collapse without waiting for the next scroll pass.
				// Fast scroll leaves widget gaps in core's progressive rendering.
				if (update.docChanged && this.scrollWakeTimer !== null) {
					window.clearTimeout(this.scrollWakeTimer);
					this.scrollWakeTimer = null;
					this.wakeNudgesRemaining = 0;
				}
				if (update.viewportChanged && !update.docChanged) {
					// The wake dispatch itself may echo a viewport recompute;
					// suppress re-arming that heartbeat.
					const wakeEchoOnlyViewport =
						!update.docChanged &&
						!update.focusChanged &&
						!seedChanged &&
						!hashModeChanged &&
						!indicatorRevisionChanged &&
						!resolutionRevisionChanged &&
						!resetGenerationChanged;
					if (
						!(
							wakeEchoOnlyViewport &&
							Date.now() - this.lastWakeDispatchAt < WAKE_ECHO_SUPPRESS_MS
						)
					) {
						if (this.scrollWakeTimer !== null) {
							window.clearTimeout(this.scrollWakeTimer);
							this.scrollWakeTimer = null;
						}
						this.wakeNudgesRemaining = WAKE_MAX_NUDGES;
						const wakeView = update.view;
						const fireWake = () => {
							this.scrollWakeTimer = null;
							// Drop is effective because no retry timer is re-armed here;
							// zeroing wakeNudgesRemaining is bookkeeping for the next arm reset.
							if (wakeView.composing) {
								this.wakeNudgesRemaining = 0;
								return;
							}
							if (!wakeView.dom || !wakeView.dom.isConnected) {
								this.wakeNudgesRemaining = 0;
								return;
							}
							if (!plugin.enabled) {
								this.wakeNudgesRemaining = 0;
								return;
							}
							this.lastWakeDispatchAt = Date.now();
							wakeView.dispatch({});
							this.wakeNudgesRemaining--;
							if (this.wakeNudgesRemaining > 0) {
								this.scrollWakeTimer = window.setTimeout(
									fireWake,
									WAKE_RETRY_GAP_MS,
								);
							}
						};
						this.scrollWakeTimer = window.setTimeout(
							fireWake,
							SCROLL_IDLE_WAKE_DELAY_MS,
						);
					}
				}
			}

			destroy(): void {
				if (this.parseRetryTimer !== null) {
					window.clearTimeout(this.parseRetryTimer);
					this.parseRetryTimer = null;
				}
				if (this.deferredRebuildTimer !== null) {
					window.clearTimeout(this.deferredRebuildTimer);
					this.deferredRebuildTimer = null;
				}
				if (this.scrollWakeTimer !== null) {
					window.clearTimeout(this.scrollWakeTimer);
					this.scrollWakeTimer = null;
				}
				this.wakeNudgesRemaining = 0;
				this.deferredRebuildGeneration++;
			}

			/**
			 * Fire the deferred rescan: repaint against current state and force
			 * the repaint via a flagless dispatch. Mid-IME compositions are
			 * retried, never built into (same policy as scheduleParseRetry); a
			 * generation mismatch means a sync rebuild superseded the queued work.
			 */
			private runDeferredRebuild(
				view: EditorView,
				generation: number,
			): void {
				if (generation !== this.deferredRebuildGeneration) return;
				if (!view.dom || !view.dom.isConnected) return;
				if (view.composing) {
					this.deferredRebuildTimer = window.setTimeout(
						() => this.runDeferredRebuild(view, generation),
						DEFERRED_REBUILD_DELAY_MS,
					);
					return;
				}
				this.deferredRebuildTimer = null;
				const next = this.buildDecorations(view, null);
				if (!decorationsEquivalent(next, this.decorations)) {
					this.decorations = next;
				}
				view.dispatch({});
			}

			/**
			 * Schedule a bounded chain of deferred rebuilds while the background
			 * parser is still working. `buildDecorations` reads `view.visibleRanges`
			 * against the partial `syntaxTree`, so we target the check at the
			 * largest visible range instead of the whole document (much shorter
			 * wait on huge notes, correct on mobile and desktop alike).
			 */
			scheduleParseRetry(view: EditorView): void {
				if (this.parseRetries >= PARSE_RETRY_MAX) return;
				let parsedUpTo = 0;
				for (const range of view.visibleRanges) {
					parsedUpTo = Math.max(parsedUpTo, range.to);
				}
				if (parsedUpTo === 0) return; // no viewport yet; update() handles it
				if (syntaxTreeAvailable(view.state, parsedUpTo)) return;
				this.parseRetries++;
				if (isMobile) {
					console.debug(`[Link Colorer] Syntax tree incomplete - retry #${this.parseRetries} in ${PARSE_RETRY_DELAY_MS}ms`);
				}
				this.parseRetryTimer = window.setTimeout(() => {
					this.parseRetryTimer = null;
					// View may have been destroyed while we waited.
					if (!view.dom || !view.dom.isConnected) return;
					// Never touch the view mid-IME-composition (CJK input); retrying
					// instead avoids interrupting an in-progress composition.
					if (view.composing) {
						this.scheduleParseRetry(view);
						return;
					}
					this.decorations = this.buildDecorations(view, null);
					// Plugin field changes between transactions are only re-read on a
					// view update; an empty transaction is the cheapest such update.
					view.dispatch({});
					this.scheduleParseRetry(view); // continue until visible range is parsed
				}, PARSE_RETRY_DELAY_MS);
			}

			buildDecorations(view: EditorView, update: ViewUpdate | null): DecorationSet {
				const builder = new RangeSetBuilder<Decoration>();
				const isDarkMode = document.body.classList.contains("theme-dark");

				// Snapshot for the conditional revision bump below: only the
				// completed-link recordStats path (shouldCache=false,
				// recordStats=true) can pin new colors into the caches here.
				const textCacheSize = textColorMap.size;
				const indexCacheSize = linkPaletteIndexMap.size;

				// One repair pass per build: collect what to decorate and which
				// targets participate, all in document order, then color from a
				// single repaired map instead of per-node getColor calls.
				// Repaired variants are display-only — caches keep base colors
				// via the recordStats calls below.
				interface PendingDeco {
					from: number;
					to: number;
					target: string;
					isAlias: boolean;
					// Exactly one span per link carries the gender glyph (set at
					// link end); the others would render a duplicate ::before.
					indicatorCarrier?: boolean;
					// True once the link has closed: only completed targets get a
					// resolution verdict. Partial (unclosed) links stay vivid and
					// unclassed while typing.
					completed?: boolean;
				}
				const pendingDecos: PendingDeco[] = [];
				const recordTargets: string[] = [];
				const repairTargets: string[] = [];
				const seenRepairTargets = new Set<string>();
				const trackRepairTarget = (target: string) => {
					if (!seenRepairTargets.has(target)) {
						seenRepairTargets.add(target);
						repairTargets.push(target);
					}
				};

				let inLink = false;
				let isEmbed = false;
				let hasPipe = false;
				let targetTextBuffer = "";
				// Decoration index where the current link's segment starts — the
				// carrier (exactly one span) is designated when the link closes.
				let linkStartIndex = pendingDecos.length;

				// Debug: Check visible ranges on mobile
				const visibleRanges = view.visibleRanges;
				if (isMobile && visibleRanges.length === 0) {
					console.warn("[Link Colorer] No visible ranges detected - this may indicate a timing issue");
				}

				for (const { from, to } of view.visibleRanges) {
					syntaxTree(view.state).iterate({
						from,
						to,
						enter: (node) => {
							const type = node.type.name;
							const text =
								type.includes("formatting") || inLink
									? view.state.sliceDoc(node.from, node.to)
									: "";

							// 1. Detect Link Start
							if (type.includes("formatting-link-start")) {
								const charBefore =
									node.from > 0
										? view.state.sliceDoc(node.from - 1, node.from)
										: "";

								// This covers cases where "![[" is parsed as a single token.
								isEmbed = charBefore === "!" || text.startsWith("!");

								inLink = true;
								hasPipe = false;
								targetTextBuffer = "";
								linkStartIndex = pendingDecos.length;
								return;
							}

							// 2. Detect Link End
							// token type is unexpected (e.g., inside an embed block).
							if (type.includes("formatting-link-end") || text === "]]") {
								if (inLink && !isEmbed && targetTextBuffer) {
									// Completed link: its canonical (base) color is recorded
									// into the caches below, in document order, and the
									// final target joins the repair set / subset check.
									recordTargets.push(targetTextBuffer);
									trackRepairTarget(targetTextBuffer);
									// Exactly one span of this link carries the marker.
									const segment = pendingDecos.slice(linkStartIndex);
									const carrier = chooseIndicatorCarrier(
										segment,
										hasPipe,
									);
									if (carrier) carrier.indicatorCarrier = true;
									// Resolution eligibility: only a CLOSED link's spans
									// consult the verdict memo; partial links stay vivid.
									for (const deco of segment) deco.completed = true;
								}
								inLink = false;
								isEmbed = false;
								return;
							}

							if (inLink && !isEmbed) {
								// 3. Runaway Safety
								// If we hit a newline while in a link, assume the link was malformed or
								// we missed the end token. This prevents coloring the rest of the document.
								// Bug 6 fix: Also reset isEmbed to prevent it from leaking into subsequent links.
								if (text.includes("\n")) {
									inLink = false;
									isEmbed = false;
									return;
								}

								if (text === "|" || type.includes("formatting-link-pipe")) {
									hasPipe = true;
									// The alias part is colored by the link's full target;
									// the target itself joins the repair set when the link
									// closes (it is not known to complete until then).
									return;
								}

								if (!type.includes("formatting")) {
									if (!hasPipe) {
										targetTextBuffer += text;
										// In-progress (partial) link text: the target is still
										// accumulating, so it stays OUT of the repair set and
										// the cache subset check (both are completed-target
										// only); the paint loop colors it per build from its
										// current text and never pins cache entries.
										pendingDecos.push({
											from: node.from,
											to: node.to,
											target: targetTextBuffer,
											isAlias: false,
										});
									} else {
										// Alias text: colored by the link's full target.
										pendingDecos.push({
											from: node.from,
											to: node.to,
											target: targetTextBuffer,
											isAlias: true,
										});
									}
								}
							}
						},
					});
				}

				// Canonical-color recording, unchanged: completed links write their
				// BASE color into the caches (never the repaired display variants).
				for (const target of recordTargets) {
					getColor(
						target,
						plugin.settings,
						isDarkMode,
						false, // shouldCache: false - do not touch load balancing
						true, // recordStats: true - register final palette index
					);
				}

				// Per-page repair: repaired display colors are computed ONCE over
				// the full document target set and cached on this view instance;
				// viewport/focus/tree-only rebuilds reuse the cached map so shades
				// do not flip while scrolling (the repair walk is order-dependent,
				// so a visible-range-only pass changed results as the viewport
				// moved). A doc edit reuses the cache only when its changed ranges
				// (composed old-doc coordinates from update.changes — per-transaction
				// ranges would be in each transaction's PREDECESSOR frame and mix
				// coordinates under multi-transaction updates) touch no stored
				// `[[...]]` span; the cached positions are remapped through the
				// same changes so the gate stays cheap on the next edit too. The
				// full-doc scanned color map holds COMPLETED targets only; partial
				// (unclosed) links are painted per build by the partial-paint path
				// below. Side effects below (record stats, backfill queueing,
				// indicator class sync) always run — the cache only short-circuits
				// the repairPageColors walk. The key is read AFTER the record loop
				// so pins made by this very build are absorbed into the key.
				// Owning file: the page-color registry key for this view's document
				// (also reused for indicator resolution below). Resolved BEFORE the
				// repair-cache reuse exit so every fresh compute records the map.
				// NO active-file fallback: a CM6 view without an owning file
				// (Canvas cards, plugin editors, embeds) must not record under —
				// and clobber — the active file's registry snapshot.
				const indicatorSourcePath =
					plugin.indicatorAdapter?.sourcePathFromView(view) ?? null;
				// Resolution verdicts for this build's unique completed targets.
				// Unresolved targets stay OUT of the repair walk below (its
				// near-gray ladder logic would misbehave on muted colors — repair
				// must only see vivid bases); they take their WCAG-conformed base
				// color directly. Partials have no verdict entry (see the
				// `completed` flag) and paint vivid/unclassed while typing.
				const verdicts = new Map<string, LinkResolutionVerdict>();
				for (const target of repairTargets) {
					verdicts.set(
						target,
						plugin.linkResolutionAdapter?.verdict(indicatorSourcePath, target) ??
							"unknown",
					);
				}
				const cached = this.repairMapCache;
				let finalColors: Map<string, string> | null = null;
				const docChanged = update?.docChanged === true;
				const changes = update?.changes;
				const changedRanges: Array<{ from: number; to: number }> = [];
				if (docChanged && changes) {
					changes.iterChangedRanges((fromA, toA) => {
						changedRanges.push({ from: fromA, to: toA });
					});
				}
				const repairKey = buildRepairCacheKey(
					view.state.doc.length,
					plugin.settings.customSeed,
					plugin.settings.hashMode,
					plugin.getColorRevision(),
					isDarkMode,
					plugin.settings.pageCollisionRepair,
					plugin.settings.repairDeltaEThreshold,
					plugin.settings.repairHueShiftMax,
					plugin.settings.repairLightnessShiftMax,
					plugin.settings.enforceContrast,
					plugin.settings.minContrastRatio,
					getResolutionRevision(),
					plugin.settings.unresolvedStyle,
					plugin.settings.unresolvedMuteStrength,
				);
				if (cached) {
					let reusable: boolean;
					if (docChanged) {
						// Length-preserving edits reach this branch (the key includes
						// doc length, so anything else already invalidates); keep the
						// colors when the edit touched no link span AND the key is
						// unchanged. The key check matters when a resolution bump
						// landed while a rebuild was pending: re-keying a pre-bump
						// cache would launder stale ΔE variants as current.
						reusable = cached.key === repairKey &&
							cached.linkPositions !== null &&
							changedRanges.every(
								(range) =>
									!cached.linkPositions!.some(
										(position) =>
											range.from <= position.to && range.to >= position.from,
									),
							);
					} else {
						reusable = cached.key === repairKey;
					}
					// Painted targets must all exist in the cached map (the full-doc
					// scan is a superset of the parser's output; the subset guard
					// catches pathological parses and doc edits that created links).
					// Completed targets only: partial (unclosed) link text never
					// enters repairTargets and is painted per build outside the map.
					if (reusable) {
						for (const target of repairTargets) {
							if (!cached.colors.has(target)) {
								reusable = false;
								break;
							}
						}
					}
					if (reusable) {
						finalColors = cached.colors;
						if (docChanged && cached.linkPositions) {
							// Cheap position refresh: remap the old spans through the
							// changes (intersection-free by construction above), and
							// re-key the cache to the current doc state.
							let positions: Array<{ from: number; to: number }> =
								cached.linkPositions;
							for (const transaction of update.transactions) {
								positions = positions.map((position) => ({
									from: transaction.changes.mapPos(position.from),
									to: transaction.changes.mapPos(position.to),
								}));
							}
							cached.linkPositions = positions;
							cached.key = repairKey;
						}
					}
				}
				// Theme note background for the WCAG gate on repair variants:
				// base colors are already conformed by getColor at computation
				// time, so only the walk's display variants are gated here.
				const backgroundHex = THEME_BACKGROUNDS[isDarkMode ? "dark" : "light"];
				if (!finalColors) {
					const scan = scanDocumentLinkTargets(view.state.doc.toString());
					// Extend the verdict map to the full-document set: the repair
					// walk and the cached map must agree for every scanned target,
					// not just the viewport's (misses fall back to "unknown").
					for (const target of scan.targets) {
						if (!verdicts.has(target)) {
							verdicts.set(
								target,
								plugin.linkResolutionAdapter?.verdict(indicatorSourcePath, target) ??
									"unknown",
							);
						}
					}
					finalColors = repairPageColors(
						scan.targets.filter(
							(target) => verdicts.get(target) !== "unresolved",
						),
						(target) => getColor(target, plugin.settings, isDarkMode, false),
						{
							enabled: plugin.settings.pageCollisionRepair,
							threshold: plugin.settings.repairDeltaEThreshold,
							hueShiftMax: plugin.settings.repairHueShiftMax,
							lightnessShiftMax: plugin.settings.repairLightnessShiftMax,
							// Contrast gate only when enforcement is on (same rule as
							// the reading-view pass in colorLinksInElement): clamped
							// minContrastRatio setting, not a hardcoded 4.5.
							...(plugin.settings.enforceContrast
								? {
										meetsContrast: (hex: string) =>
											contrastRatio(hex, backgroundHex) >=
											Math.min(MAX_CONTRAST_FLOOR, Math.max(MIN_CONTRAST_FLOOR, plugin.settings.minContrastRatio)),
									}
								: {}),
						},
					);
					// Unresolved targets rejoin the map with their base color (no
					// repair variants): the paint loop mutes per style, and the
					// page-color registry below stays complete for peers.
					for (const target of scan.targets) {
						if (!finalColors.has(target)) {
							finalColors.set(
								target,
								getColor(target, plugin.settings, isDarkMode, false),
							);
						}
					}
					this.repairMapCache = {
						key: repairKey,
						colors: finalColors,
						linkPositions: scan.positions,
					};
					// Record the page's painted colors for peer display-color
					// lookups; notify peers (debounced) when the ACTIVE page's map
					// changed. Repaired variants are display-only: this registry is
					// the only place the full-document repaired map is stored.
					if (indicatorSourcePath) {
						const pageChanged = recordPageColors(
							indicatorSourcePath,
							mutedForRecording(finalColors, verdicts, plugin.settings, isDarkMode),
							plugin.settings,
						);
						if (
							pageChanged &&
							indicatorSourcePath ===
								(plugin.app.workspace.getActiveFile()?.path ?? null)
						) {
							plugin.schedulePageUpdateRecolor();
						}
					}
				}


				// Completed targets of this build: a map miss for one of these is
				// a pathological parse (skip), while a miss for anything else is
				// partial (unclosed) link text → per-build paint path below.
				const completedTargets = new Set(recordTargets);

				for (const deco of pendingDecos) {
					// Cached/repaired path first; partial (unclosed) link text
					// misses the map (the full-doc scan only holds completed
					// targets) and is painted per build from its current text:
					// the uncached getColor already returns the WCAG-conformed
					// base color without pinning caches.
					let color = finalColors.get(deco.target);
					if (!color) {
						if (completedTargets.has(deco.target)) continue;
						color = getColor(deco.target, plugin.settings, isDarkMode, false);
					}
					// Synchronous memo lookup (carriers only): a miss renders
					// marker-free now and queues a batched async backfill
					// (indicators-adapter.ts); the backfill's revision bump
					// rebuilds via the update() predicate.
					const indicatorClass = deco.indicatorCarrier
						? plugin.indicatorAdapter?.syncIndicatorClass(
								deco.target,
								indicatorSourcePath,
							) ?? ""
						: "";
					// Missing-note separation: verdicts only exist for completed
					// targets — partials (typing) stay vivid and unclassed.
					const verdict = deco.completed
						? verdicts.get(deco.target) ?? "unknown"
						: "unknown";
					const unresolvedStyle = plugin.settings.unresolvedStyle;
					if (verdict === "unresolved" && unresolvedStyle === "native") {
						// Native: emit no mark at all — Obsidian's own unresolved
						// span styling shows through untouched.
						continue;
					}
					let painted = color;
					if (verdict === "unresolved" &&
						(unresolvedStyle === "muted" || unresolvedStyle === "muted+marked")
					) {
						painted = muteColor(
							color,
							plugin.settings.unresolvedMuteStrength / 100,
							isDarkMode,
							plugin.settings,
						);
					}
					// Marker class rides 'marked'-containing styles only — plain
					// 'muted' is desaturation ONLY (matches the settings copy).
					const unresolvedMarked =
						verdict === "unresolved" &&
						(unresolvedStyle === "marked" || unresolvedStyle === "muted+marked");
					const style = generateStyleString(painted, plugin.settings);
					const className = `${deco.isAlias ? "consistent-link-alias" : "consistent-link-target"}${indicatorClass ? ` ${indicatorClass}` : ""}${unresolvedMarked ? ` ${UNRESOLVED_CLASS}` : ""}`;
					const memoKey = `${style}|${className}`;
					let decoration = decorationMemo.get(memoKey);
					if (!decoration) {
						decoration = Decoration.mark({
							attributes: {
								style,
							},
							class: className,
						});
						if (decorationMemo.size >= DECORATION_MEMO_CAP) {
							decorationMemo.clear();
						}
						decorationMemo.set(memoKey, decoration);
					}
					builder.add(deco.from, deco.to, decoration);
				}

				// Peer-facing signal: a completed link was recorded into the
				// color caches during this build (at most one bump per build).
				if (
					textColorMap.size !== textCacheSize ||
					linkPaletteIndexMap.size !== indexCacheSize
				) {
					plugin.bumpColorRevision();
				}

				// Per-instance paint tracking: this build painted with these
				// values, so record them on the instance that painted
				// (constructor, update(), and parse-retry builds all flow through
				// here). Module-level sentinels let the first view consume the
				// change signal and left every other view stale.
				this.lastKnownSeed = plugin.settings.customSeed;
				this.lastKnownHashMode = plugin.settings.hashMode;
				this.lastKnownIndicatorRevision = getIndicatorRevision();
				this.lastKnownResolutionRevision = getResolutionRevision();
				this.lastKnownResetGeneration = colorResetGeneration;

				return builder.finish();
			}
		};
}

function createLinkColorExtension(plugin: LinkColorPlugin, isMobile: boolean) {
	return ViewPlugin.fromClass(createLinkColorViewClass(plugin, isMobile), {
		decorations: (v) => v.decorations,
	});
}



/**
 * Generate a compact inline style string for link coloring.
 * Mobile WebKit can be strict about whitespace in style attributes,
 * so we produce a clean, single-line string with no extra whitespace.
 */
function generateStyleString(color: string, _settings: LinkColorSettings): string {
	return `color:${color} !important;-webkit-text-fill-color:${color} !important;--link-color:${color} !important;--link-external-color:${color} !important;`;
}
