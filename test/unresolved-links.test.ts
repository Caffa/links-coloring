/**
 * Missing-note (unresolved link) separation: the pure verdict memo, the pure
 * mute color, and the adapter's wholesale invalidation + cold-start gate.
 * Same mock style as test/indicators-adapter.test.ts — no DOM.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LinkResolutionMemo,
	UNRESOLVED_CLASS,
	bumpResolutionRevision,
	composeResolutionKey,
	getResolutionRevision,
	resetResolutionRevision,
	stripLinkSubpath,
} from "../src/link-resolution";
import { LinkResolutionAdapter } from "../src/link-resolution-adapter";
import {
	MAX_EFFECTIVE_MUTE,
	muteColor,
} from "../src/unresolved-mute";
import { DEFAULT_SETTINGS, type LinkColorSettings } from "../src/settings-data";
import { contrastRatio, parseHexRgb } from "../src/color-distance";
import { hslToRgb, rgbToHex, rgbToHsl } from "../src/color-utils";
import { THEME_BACKGROUNDS } from "../src/page-repair";

type Handler = (...args: unknown[]) => void;

/** Handler-capture app stub with a controllable link resolver. */
function makeHost(resolver: (linkpath: string, sourcePath: string) => unknown) {
	const vaultHandlers = new Map<string, Handler[]>();
	const metaHandlers = new Map<string, Handler[]>();
	const registered: unknown[] = [];
	const refresh = vi.fn();
	const capture =
		(map: Map<string, Handler[]>) =>
		(name: string, callback: Handler) => {
			if (!map.has(name)) map.set(name, []);
			map.get(name)!.push(callback);
			return { off: () => {} };
		};
	return {
		host: {
			app: {
				vault: { on: vi.fn(capture(vaultHandlers)) },
				metadataCache: {
					getFirstLinkpathDest: vi.fn(resolver),
					on: vi.fn(capture(metaHandlers)),
				},
			},
			registerEvent: (ref: unknown) => registered.push(ref),
			refreshLinkResolution: refresh,
		},
		registered,
		refresh,
		vaultHandlers,
		metaHandlers,
	};
}

// --- pure key/subpath helpers ---

describe("link-resolution keys and subpaths", () => {
	it("strips heading/block subpaths and pipes before resolving", () => {
		expect(stripLinkSubpath("Note#Heading")).toBe("Note");
		expect(stripLinkSubpath("Note#^block-id")).toBe("Note");
		expect(stripLinkSubpath("Note|Alias")).toBe("Note");
		expect(stripLinkSubpath("  Note ")).toBe("Note");
		expect(stripLinkSubpath("")).toBe("");
	});

	it("keys verdicts per source context with a \\0 separator", () => {
		expect(composeResolutionKey("a.md", "Note")).toBe("a.md\u0000Note");
		expect(composeResolutionKey(null, "Note")).toBe("\u0000Note");
		expect(composeResolutionKey("a.md", "Note")).not.toBe(
			composeResolutionKey("b.md", "Note"),
		);
	});
});

// --- resolution revision (darkModeRevision pattern) ---

describe("resolution revision", () => {
	beforeEach(() => resetResolutionRevision());

	it("starts at 0 and bumps monotonically", () => {
		expect(getResolutionRevision()).toBe(0);
		bumpResolutionRevision();
		bumpResolutionRevision();
		expect(getResolutionRevision()).toBe(2);
		resetResolutionRevision();
		expect(getResolutionRevision()).toBe(0);
	});
});

// --- LRU verdict memo ---

describe("LinkResolutionMemo", () => {
	it("returns unknown before ready without consulting the resolver", () => {
		const resolve = vi.fn(() => null);
		const memo = new LinkResolutionMemo(resolve, 64);
		expect(memo.verdict("a.md", "Ghost")).toBe("unknown");
		expect(resolve).not.toHaveBeenCalled();
	});

	it("maps truthy resolver results to resolved, falsy to unresolved", () => {
		const resolve = vi.fn((linkpath: string) =>
			linkpath === "Real" ? { path: "Real.md" } : null,
		);
		const memo = new LinkResolutionMemo(resolve, 64);
		memo.setReady();
		expect(memo.verdict("a.md", "Real")).toBe("resolved");
		expect(memo.verdict("a.md", "Ghost")).toBe("unresolved");
	});

	it("memo hits per source+linkpath: one resolver call per unique key", () => {
		const resolve = vi.fn(() => null);
		const memo = new LinkResolutionMemo(resolve, 64);
		memo.setReady();
		expect(memo.verdict("a.md", "Ghost")).toBe("unresolved");
		expect(memo.verdict("a.md", "Ghost")).toBe("unresolved");
		expect(memo.verdict("b.md", "Ghost")).toBe("unresolved");
		expect(memo.verdict("a.md", "Ghost#Sub")).toBe("unresolved");
		expect(resolve).toHaveBeenCalledTimes(2); // a.md+Ghost (cached incl. subpath), b.md+Ghost
	});

	it("unknown for a null source context and for empty targets", () => {
		const resolve = vi.fn(() => null);
		const memo = new LinkResolutionMemo(resolve, 64);
		memo.setReady();
		expect(memo.verdict(null, "Ghost")).toBe("unknown");
		expect(memo.verdict("a.md", "#heading-only")).toBe("unknown");
		expect(resolve).not.toHaveBeenCalled();
	});

	it("clear() forces a re-resolve (wholesale invalidation)", () => {
		const resolve = vi.fn(() => null);
		const memo = new LinkResolutionMemo(resolve, 64);
		memo.setReady();
		expect(memo.verdict("a.md", "Ghost")).toBe("unresolved");
		memo.clear();
		expect(memo.verdict("a.md", "Ghost")).toBe("unresolved");
		expect(resolve).toHaveBeenCalledTimes(2);
	});
});

// --- mute color ---

describe("muteColor", () => {
	const settings: LinkColorSettings = { ...DEFAULT_SETTINGS };

	it("strength 0 returns the color unchanged", () => {
		const base = getColorConformingBase("#e78284", true, settings);
		expect(muteColor(base, 0, true, settings)).toBe(base);
	});

	it("preserves hue while scaling saturation (dark theme)", () => {
		// A vivid, already-legible base: ensureContrast returns it untouched,
		// so the only change can come from the saturation scale.
		const base = "#7aa2f7";
		expect(contrastRatio(base, THEME_BACKGROUNDS.dark)).toBeGreaterThanOrEqual(4.5);
		const muted = muteColor(base, 0.6, true, settings);
		const baseHsl = rgbToHsl(...parseHexRgb(base));
		const mutedHsl = rgbToHsl(...parseHexRgb(muted));
		// Hex (8-bit) quantization allows ~1 point of round-trip drift.
		expect(Math.abs(mutedHsl.h - baseHsl.h)).toBeLessThan(1);
		expect(Math.abs(mutedHsl.s - baseHsl.s * 0.4)).toBeLessThan(2);
		expect(Math.abs(mutedHsl.l - baseHsl.l)).toBeLessThan(2);
	});

	it("clamps the effective strength to MAX_EFFECTIVE_MUTE", () => {
		const base = "#e78284";
		expect(muteColor(base, 1, true, settings)).toBe(
			muteColor(base, MAX_EFFECTIVE_MUTE, true, settings),
		);
	});

	it("keeps the WCAG contrast floor at extreme strength", () => {
		// A vivid base that fails 4.5:1 on the dark note background: muting
		// alone keeps failing, and the conform afterwards must restore
		// legibility (lightness-only — the hue survives).
		const base = "#cc4444";
		const dark = THEME_BACKGROUNDS.dark;
		const hsl = rgbToHsl(...parseHexRgb(base));
		const mutedOnly = rgbToHex(
			...Object.values(
				hslToRgb(hsl.h, hsl.s * (1 - MAX_EFFECTIVE_MUTE), hsl.l),
			) as [number, number, number],
		);
		expect(contrastRatio(base, dark)).toBeLessThan(4.5);
		expect(contrastRatio(mutedOnly, dark)).toBeLessThan(4.5);
		const painted = muteColor(base, MAX_EFFECTIVE_MUTE, true, settings);
		expect(contrastRatio(painted, dark)).toBeGreaterThanOrEqual(4.5);
		const paintedHsl = rgbToHsl(...parseHexRgb(painted));
		expect(Math.abs(paintedHsl.h - hsl.h)).toBeLessThan(1);
	});

	it("respects enforceContrast: off returns the raw muted color", () => {
		const off: LinkColorSettings = { ...settings, enforceContrast: false };
		const base = "#cc4444";
		const hsl = rgbToHsl(...parseHexRgb(base));
		const expected = rgbToHex(
			...Object.values(
				hslToRgb(hsl.h, hsl.s * (1 - 0.5), hsl.l),
			) as [number, number, number],
		);
		expect(muteColor(base, 0.5, true, off)).toBe(expected);
	});
});

/** Mute-conform a base the way the renderer pipeline produces one (cached colors are pre-conformed). */
function getColorConformingBase(
	hex: string,
	isDarkMode: boolean,
	settings: LinkColorSettings,
): string {
	return muteColor(hex, 0, isDarkMode, settings);
}

// --- adapter (Obsidian glue, mocked app) ---

describe("LinkResolutionAdapter", () => {
	beforeEach(() => {
		resetResolutionRevision();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("attach wires vault create/delete/rename and metadataCache resolved", () => {
		const { host, registered } = makeHost(() => null);
		const adapter = new LinkResolutionAdapter(host);
		adapter.attach();
		expect(host.app.vault.on).toHaveBeenCalledWith(
			"create",
			expect.any(Function),
		);
		expect(host.app.vault.on).toHaveBeenCalledWith(
			"delete",
			expect.any(Function),
		);
		expect(host.app.vault.on).toHaveBeenCalledWith(
			"rename",
			expect.any(Function),
		);
		expect(host.app.metadataCache.on).toHaveBeenCalledWith(
			"resolved",
			expect.any(Function),
		);
		expect(registered.length).toBe(4);
	});

	it("vault create clears the memo, bumps the revision, refreshes (debounced)", async () => {
		const { host, refresh, vaultHandlers, metaHandlers } = makeHost(
			(linkpath) => (linkpath === "Real" ? { path: "Real.md" } : null),
		);
		const adapter = new LinkResolutionAdapter(host);
		adapter.attach();
		// Cold start: unknown until "resolved" flips the gate.
		expect(adapter.verdict("a.md", "Real")).toBe("unknown");
		metaHandlers.get("resolved")![0]!();
		expect(adapter.verdict("a.md", "Real")).toBe("resolved"); // ready now
		expect(adapter.verdict("a.md", "Real")).toBe("resolved"); // memo hit

		const revisionBefore = getResolutionRevision();
		vaultHandlers.get("create")![0]!();
		// Debounced: nothing landed yet.
		expect(getResolutionRevision()).toBe(revisionBefore);
		expect(refresh).not.toHaveBeenCalled();
		vi.advanceTimersByTime(500);
		// Memo was cleared + revision bumped + routine repaint requested.
		expect(getResolutionRevision()).toBeGreaterThan(revisionBefore);
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("first metadataCache resolved flips the cold-start gate", () => {
		const { host, metaHandlers } = makeHost(() => null);
		const adapter = new LinkResolutionAdapter(host);
		adapter.attach();
		expect(adapter.verdict("a.md", "Ghost")).toBe("unknown");
		metaHandlers.get("resolved")![0]!();
		expect(adapter.verdict("a.md", "Ghost")).toBe("unresolved");
	});

	it("second 'resolved' fire after ready is a no-op (re-fired per edit)", () => {
		const resolve = vi.fn(() => null);
		const { host, refresh, metaHandlers } = makeHost(resolve);
		const adapter = new LinkResolutionAdapter(host);
		adapter.attach();
		// First fire flips the gate; its debounced invalidation lands and
		// clears the memo once.
		metaHandlers.get("resolved")![0]!();
		expect(adapter.verdict("a.md", "Ghost")).toBe("unresolved");
		vi.advanceTimersByTime(500);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(adapter.verdict("a.md", "Ghost")).toBe("unresolved"); // re-resolved
		const resolveCallsBefore = resolve.mock.calls.length;

		// Obsidian re-fires "resolved" after every note edit (resolver onStop
		// drain). Once ready it must do nothing: memo kept, no revision bump,
		// no second repaint.
		const revisionBefore = getResolutionRevision();
		metaHandlers.get("resolved")![0]!();
		vi.advanceTimersByTime(500);
		expect(adapter.verdict("a.md", "Ghost")).toBe("unresolved"); // memo survived
		expect(resolve.mock.calls.length).toBe(resolveCallsBefore);
		expect(getResolutionRevision()).toBe(revisionBefore);
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("a warm index at attach skips the cold-start wait", () => {
		const { host } = makeHost(() => null);
		(
			host.app.metadataCache as { resolvedLinks?: Record<string, unknown> }
		).resolvedLinks = { "Note.md": {} };
		const adapter = new LinkResolutionAdapter(host);
		adapter.attach();
		expect(adapter.verdict("a.md", "Ghost")).toBe("unresolved");
	});

	it("dispose cancels the pending invalidation", () => {
		const { host, refresh, metaHandlers } = makeHost(() => null);
		const adapter = new LinkResolutionAdapter(host);
		adapter.attach();
		metaHandlers.get("resolved")![0]!();
		adapter.dispose();
		const revisionBefore = getResolutionRevision();
		vi.advanceTimersByTime(500);
		expect(getResolutionRevision()).toBe(revisionBefore);
		expect(refresh).not.toHaveBeenCalled();
	});

	it("exposes the shared marker class used by both renderers and CSS", () => {
		expect(UNRESOLVED_CLASS).toBe("lc-unresolved");
	});
});
