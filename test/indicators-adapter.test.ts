/**
 * Tests for the metadata adapter (src/indicators-adapter.ts): synchronous
 * decoration lookups against the LRU-backed memo, batched async backfills,
 * unresolved-link retry guard (never cached as final), mtime-keyed
 * invalidation via metadataCache "changed", and settings-source resets.
 *
 * Fake host mirrors IndicatorHost structurally; no Obsidian runtime needed
 * (vitest aliases "obsidian" to test/obsidian-mock.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_SETTINGS,
	type LinkColorSettings,
} from "../src/settings-data";
import { IndicatorAdapter, type IndicatorHost } from "../src/indicators-adapter";
import { getIndicatorRevision, resetIndicatorState } from "../src/indicators";

const FEMALE_BODY = [
	"---",
	"aliases:",
	"  - Nara Fumika",
	"---",
	"# About",
	"gender:: Female",
].join("\n");

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

class FakeHost implements IndicatorHost {
	settings: LinkColorSettings = { ...DEFAULT_SETTINGS };
	bodies = new Map<string, string>();
	frontmatter = new Map<string, Record<string, unknown>>();
	mtimes = new Map<string, number>();
	resolve: (linkpath: string, sourcePath: string) => string | null;
	changedListener: ((file: { path: string }) => void) | null = null;
	reads = 0;
	activeReads = 0;
	maxConcurrentReads = 0;
	refreshes = 0;
	/** When set, every read awaits this (in-flight race control). */
	gate: Promise<void> | undefined;
	/** Reject this many upcoming reads (file deleted mid-flight simulation). */
	failReads = 0;

	constructor(resolvable: boolean = true) {
		this.resolve = resolvable
			? (linkpath, _sourcePath) => {
					// Obsidian-like: exact path, or basename match on the last
					// segment (heading subpaths are stripped by the real API).
					const base = linkpath.replace(/#.*$/u, "");
					const direct = this.bodies.has(`${base}.md`) ? `${base}.md` : null;
					if (direct) return direct;
					const name = base.slice(base.lastIndexOf("/") + 1);
					return this.bodies.has(`${name}.md`) ? `${name}.md` : null;
				}
			: () => null;
	}

	app = {
		vault: {
			cachedRead: async (file: { path: string }): Promise<string> => {
				this.reads++;
				this.activeReads++;
				this.maxConcurrentReads = Math.max(
					this.maxConcurrentReads,
					this.activeReads,
				);
				if (this.gate) await this.gate;
				if (this.failReads > 0) {
					this.failReads--;
					this.activeReads--;
					throw new Error("file deleted mid-flight");
				}
				const body = this.bodies.get(file.path) ?? "";
				this.activeReads--;
				return body;
			},
		},
		metadataCache: {
			getFirstLinkpathDest: (
				linkpath: string,
				sourcePath: string,
			): { path: string; stat: { mtime: number } } | null => {
				const path = this.resolve(linkpath, sourcePath);
				if (!path) return null;
				return { path, stat: { mtime: this.mtimes.get(path) ?? 1 } };
			},
			getFileCache: (
				file: { path: string },
			): { frontmatter?: Record<string, unknown> } | null => {
				const fm = this.frontmatter.get(file.path);
				return fm ? { frontmatter: fm } : null;
			},
			on: (
				_name: string,
				callback: (file: { path: string }) => void,
			): unknown => {
				this.changedListener = callback;
				return {};
			},
		},
	};

	registerEvent(_reference: unknown): void {}
	refreshIndicators(): void {
		this.refreshes++;
	}

	addFile(path: string, body: string, mtime = 1): void {
		this.bodies.set(path, body);
		this.mtimes.set(path, mtime);
	}
}

function makeAdapter(host: FakeHost): IndicatorAdapter {
	const adapter = new IndicatorAdapter(host);
	resetIndicatorState();
	adapter.syncSettings();
	return adapter;
}

async function settle(adapter: IndicatorAdapter): Promise<void> {
	await adapter.whenIdle();
	await flush();
}

describe("IndicatorAdapter backfill and sync lookup", () => {
	it("queues a prefix-matched miss, then marks it after backfill (with revision bump)", async () => {
		const host = new FakeHost();
		host.addFile("Char - Nara Fumika.md", FEMALE_BODY);
		const adapter = makeAdapter(host);

		const sourcePath = "Novel/Game of Thrones/Family/Chapter - T1.md";
		// Miss renders marker-free NOW and queues the backfill.
		const beforeBump = getIndicatorRevision();
		expect(adapter.syncIndicatorClass("Char - Nara Fumika", sourcePath)).toBe("");
		await settle(adapter);
		expect(getIndicatorRevision()).toBeGreaterThan(beforeBump);

		// Filled: the memo map serves the class synchronously.
		expect(adapter.syncIndicatorClass("Char - Nara Fumika", sourcePath)).toBe("lc-ind-f");
		// Warm: no additional file reads (memoized per cleaned target).
		const readsAfterWarm = host.reads;
		adapter.syncIndicatorClass("Char - Nara Fumika", sourcePath);
		expect(host.reads).toBe(readsAfterWarm);
	});

	it("marks aliased forms, plain forms, and path-inclusive targets", async () => {
		const host = new FakeHost();
		host.addFile("Char - Balerion (Dragon).md", "gender:: Male");
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Balerion (Dragon)", "src.md")).toBe("");
		// Path-inclusive target classifies on its basename.
		expect(adapter.syncIndicatorClass("World Building/Char - Balerion (Dragon)", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("char - balerion (dragon)", "src.md")).toBe("lc-ind-m");
		expect(adapter.syncIndicatorClass("World Building/Char - Balerion (Dragon)", "src.md")).toBe("lc-ind-m");
	});

	it("never marks non-prefix targets and never reads files for them", async () => {
		const host = new FakeHost();
		host.addFile("Chapter - T1 Stupified.md", "gender:: Female");
		const adapter = makeAdapter(host);

		await settle(adapter);
		expect(adapter.syncIndicatorClass("Chapter - T1 Stupified", "src.md")).toBe("");
		expect(host.reads).toBe(0);
		expect(host.refreshes).toBe(0);
	});

	it("does nothing (no class, no queue) when the feature is disabled", async () => {
		const host = new FakeHost();
		host.addFile("Char - Nara Fumika.md", FEMALE_BODY);
		host.settings.indicatorsEnabled = false;
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Nara Fumika", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Nara Fumika", "src.md")).toBe("");
		expect(host.reads).toBe(0);
	});

	it("reads frontmatter first, falling back to the inline body field", async () => {
		const host = new FakeHost();
		host.addFile("Char - Conflict.md", "gender:: Male");
		host.frontmatter.set("Char - Conflict.md", { gender: "Female" });
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Conflict", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Conflict", "src.md")).toBe("lc-ind-f");
	});

	it("caches unknown gender as null (one read, no requeue, no marker)", async () => {
		const host = new FakeHost();
		host.addFile("Char - Mystery.md", "gender::");
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Mystery", "src.md")).toBe("");
		await settle(adapter);
		expect(host.reads).toBe(1);
		expect(adapter.syncIndicatorClass("Char - Mystery", "src.md")).toBe("");
		expect(host.reads).toBe(1);
	});

	it("falls through to the body field when frontmatter is present but null", async () => {
		const host = new FakeHost();
		host.addFile("Char - Fm.md", "gender:: Male");
		host.frontmatter.set("Char - Fm.md", { gender: null });
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Fm", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Fm", "src.md")).toBe("lc-ind-m");
	});

	it("falls through to the body field when frontmatter is an unknown value", async () => {
		const host = new FakeHost();
		host.addFile("Char - Other.md", "gender:: Female");
		host.frontmatter.set("Char - Other.md", { gender: "Other" });
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Other", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Other", "src.md")).toBe("lc-ind-f");
	});

	it("strips heading subpaths before resolution", async () => {
		const host = new FakeHost();
		host.addFile("Char - Nara Fumika.md", FEMALE_BODY);
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Nara Fumika#About", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Nara Fumika#About", "src.md")).toBe("lc-ind-f");
	});

	it("keys resolution per source context: ambiguous basenames resolve independently", async () => {
		const host = new FakeHost();
		host.addFile("Char - Kol (A).md", "gender:: Female");
		host.addFile("Char - Kol (B).md", "gender:: Male");
		host.resolve = (linkpath, sourcePath) => {
			if (sourcePath.startsWith("Novel/A/")) return "Char - Kol (A).md";
			if (sourcePath.startsWith("Novel/B/")) return "Char - Kol (B).md";
			return null;
		};
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Kol", "Novel/A/Chapter - T1.md")).toBe("");
		expect(adapter.syncIndicatorClass("Char - Kol", "Novel/B/Chapter - T2.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Kol", "Novel/A/Chapter - T1.md")).toBe("lc-ind-f");
		expect(adapter.syncIndicatorClass("Char - Kol", "Novel/B/Chapter - T2.md")).toBe("lc-ind-m");
		// Two independent entries, not one global overwrite of the same text.
		const internals = adapter as unknown as { targetEntries: { size: number } };
		expect(internals.targetEntries.size).toBe(2);
	});
});

describe("IndicatorAdapter unresolved-link guard", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("never caches resolution failure as final; retries after the TTL", async () => {
		const host = new FakeHost(true);
		const adapter = makeAdapter(host);
		const metadataReady = host.resolve;
		host.resolve = () => null; // metadata index "not ready" (mobile cold start)

		expect(adapter.syncIndicatorClass("Char - Ghost", "src.md")).toBe("");
		await vi.advanceTimersByTimeAsync(10);
		// Still no marker, and nothing cached: retrying later is allowed.
		expect(adapter.syncIndicatorClass("Char - Ghost", "src.md")).toBe("");

		// Metadata arrives; before the retry TTL the attempt is still guarded.
		host.resolve = metadataReady;
		host.addFile("Char - Ghost.md", "gender:: Male");
		await vi.advanceTimersByTimeAsync(1000);
		expect(adapter.syncIndicatorClass("Char - Ghost", "src.md")).toBe("");

		await vi.advanceTimersByTimeAsync(5000); // past UNRESOLVED_RETRY_MS
		expect(adapter.syncIndicatorClass("Char - Ghost", "src.md")).toBe("");
		await vi.advanceTimersByTimeAsync(20);
		expect(adapter.syncIndicatorClass("Char - Ghost", "src.md")).toBe("lc-ind-m");
	});
});

describe("IndicatorAdapter race and drain hardening", () => {
	it("pump keeps draining after a backfill read rejects (file deleted mid-flight)", async () => {
		const host = new FakeHost();
		for (let i = 1; i <= 5; i++) {
			host.addFile(`Char - Target${i}.md`, "gender:: Female");
		}
		host.failReads = 4;
		const adapter = makeAdapter(host);

		for (let i = 1; i <= 4; i++) {
			adapter.syncIndicatorClass(`Char - Target${i}`, "src.md");
		}
		// Slots must be released by the rejection path; the queue drains.
		await settle(adapter);
		expect(host.reads).toBe(4);

		// With the old bug the four leaked slots would starve the pump forever.
		adapter.syncIndicatorClass("Char - Target5", "src.md");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Target5", "src.md")).toBe("lc-ind-f");
	});

	it("discards an in-flight read that lands after invalidateFile purged the state", async () => {
		const host = new FakeHost();
		host.addFile("Char - Race.md", "gender:: Female", 100);
		const adapter = makeAdapter(host);
		let releaseGate!: () => void;
		host.gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});

		adapter.syncIndicatorClass("Char - Race", "src.md");
		await flush(); // pump started; the read hangs on the gate
		expect(host.reads).toBe(1);

		// The file is edited while the read is in flight: gender flips, mtime
		// bumps, and the debounce window is entered via invalidateFile.
		host.addFile("Char - Race.md", "gender:: Male", 200);
		adapter.invalidateFile("Char - Race.md");

		releaseGate();
		host.gate = undefined;
		await settle(adapter);
		// The pre-edit value must NOT have been re-stored after the purge.
		const internals = adapter as unknown as {
			targetEntries: { has(key: string): boolean };
		};
		expect(internals.targetEntries.has("src.md|char - race")).toBe(false);
		expect(adapter.syncIndicatorClass("Char - Race", "src.md")).toBe("");

		// The next lookup re-queues and resolves with the POST-edit value.
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Race", "src.md")).toBe("lc-ind-m");
	});

	it("resetState keeps slots consistent with in-flight reads (no leaked/negative slots)", async () => {
		const host = new FakeHost();
		host.addFile("Char - Inflight.md", "gender:: Female");
		const adapter = makeAdapter(host);
		let releaseGate!: () => void;
		host.gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});

		adapter.syncIndicatorClass("Char - Inflight", "src.md");
		await flush(); // read in flight (hanging)
		adapter.resetState(); // wipe with a read in flight
		releaseGate();
		host.gate = undefined;
		// The in-flight read settles; its slot frees via the floor guard, and
		// a fresh backfill still drains and marks (pump not starved).
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Inflight", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Inflight", "src.md")).toBe("lc-ind-f");
	});
});

describe("IndicatorAdapter invalidation and revision bumps", () => {
	it("purges affected entries on invalidateFile and re-resolves with the new mtime", async () => {
		const host = new FakeHost();
		host.addFile("Char - Nara Fumika.md", FEMALE_BODY, 100);
		host.addFile("Char - Other.md", "gender:: Male", 100);
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Nara Fumika", "src.md")).toBe("");
		expect(adapter.syncIndicatorClass("Char - Other", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Nara Fumika", "src.md")).toBe("lc-ind-f");

		// The file is edited: gender flips and mtime bumps.
		host.addFile("Char - Nara Fumika.md", "gender:: Male", 200);
		const beforeInvalidate = getIndicatorRevision();
		adapter.invalidateFile("Char - Nara Fumika.md");
		expect(getIndicatorRevision()).toBeGreaterThan(beforeInvalidate);

		expect(adapter.syncIndicatorClass("Char - Nara Fumika", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Nara Fumika", "src.md")).toBe("lc-ind-m");
		// Untouched target survives the invalidation (memo per target text).
		expect(adapter.syncIndicatorClass("Char - Other", "src.md")).toBe("lc-ind-m");
	});

	it("does not bump the revision when nothing matched", () => {
		const host = new FakeHost();
		const adapter = makeAdapter(host);
		const before = getIndicatorRevision();
		adapter.invalidateFile("Unrelated - File.md");
		expect(getIndicatorRevision()).toBe(before);
	});

	it("wires metadataCache 'changed' through a 500ms debounce", async () => {
		vi.useFakeTimers();
		try {
			const host = new FakeHost();
			host.addFile("Char - Nara Fumika.md", FEMALE_BODY, 1);
			const adapter = makeAdapter(host);
			adapter.attach();

			expect(adapter.syncIndicatorClass("Char - Nara Fumika", "src.md")).toBe("");
			await vi.advanceTimersByTimeAsync(20);
			const spy = vi.spyOn(adapter, "invalidateFile");

			host.changedListener?.({ path: "Char - Nara Fumika.md" });
			// Debounced: no invalidation yet.
			expect(spy).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(600);
			expect(spy).toHaveBeenCalledWith("Char - Nara Fumika.md");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("IndicatorAdapter settings and lifecycle", () => {
	it("resets cached kinds when the data-source key changes", async () => {
		const host = new FakeHost();
		host.addFile("Char - Drift.md", "gender:: Female\nsex:: Male");
		const adapter = makeAdapter(host);

		expect(adapter.syncIndicatorClass("Char - Drift", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Drift", "src.md")).toBe("lc-ind-f");

		// Switch the key to "sex": cached genders are stale for the new source.
		host.settings.indicatorKey = "sex";
		adapter.syncSettings();
		expect(adapter.syncIndicatorClass("Char - Drift", "src.md")).toBe("");
		await settle(adapter);
		expect(adapter.syncIndicatorClass("Char - Drift", "src.md")).toBe("lc-ind-m");
	});

	it("keeps cached kinds when key and prefixes are unchanged", () => {
		const host = new FakeHost();
		host.addFile("Char - Keep.md", "gender:: Female");
		const adapter = makeAdapter(host);

		const before = getIndicatorRevision();
		adapter.syncSettings();
		expect(getIndicatorRevision()).toBe(before);
	});

	it("caps concurrent backfill reads at 4", async () => {
		const host = new FakeHost();
		for (let i = 1; i <= 6; i++) {
			host.addFile(`Char - Target${i}.md`, "gender:: Female");
		}
		const adapter = makeAdapter(host);

		for (let i = 1; i <= 6; i++) {
			adapter.syncIndicatorClass(`Char - Target${i}`, "src.md");
		}
		await settle(adapter);
		expect(host.maxConcurrentReads).toBeLessThanOrEqual(4);
		for (let i = 1; i <= 6; i++) {
			expect(adapter.syncIndicatorClass(`Char - Target${i}`, "src.md")).toBe("lc-ind-f");
		}
	});

	it("refreshes views (debounced) after backfill fills land", async () => {
		const host = new FakeHost();
		host.addFile("Char - Refresh.md", "gender:: Female");
		const adapter = makeAdapter(host);

		adapter.syncIndicatorClass("Char - Refresh", "src.md");
		await settle(adapter);
		// Refresh is debounced 250ms; give it room to fire (real timers).
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(host.refreshes).toBe(1);
	});

	it("dispose clears pending work and cancels debounced refreshes", async () => {
		const host = new FakeHost();
		host.addFile("Char - Dying.md", "gender:: Female");
		const adapter = makeAdapter(host);

		adapter.syncIndicatorClass("Char - Dying", "src.md");
		adapter.dispose();
		await settle(adapter);
		expect(host.reads).toBe(0);
		expect(host.refreshes).toBe(0);
	});

	it("disposes cleanly in a DOM-less environment (body props manager is a no-op)", () => {
		const host = new FakeHost();
		const adapter = makeAdapter(host);

		// Node test environment: no `document`, so the body glyph-property
		// manager must stay a no-op that never throws.
		expect(() => adapter.syncSettings()).not.toThrow();
		expect(() => adapter.dispose()).not.toThrow();
		if (typeof document !== "undefined") {
			expect(document.getElementById("link-colorer-indicator-glyphs")).toBeNull();
		}
	});

	it("extracts the source path from editorInfoField state", () => {
		const host = new FakeHost();
		const adapter = makeAdapter(host);
		const view = {
			state: {
				field: () => ({ file: { path: "Novel/Family/Chapter - T1.md" } }),
			},
		};
		const info = adapter.sourcePathFromView(view as never);
		expect(info).toBe("Novel/Family/Chapter - T1.md");
	});

	it("syncElementClass sets, replaces, and clears the marker class", () => {
		const host = new FakeHost();
		const adapter = makeAdapter(host);
		const classes = new Set<string>();
		const el = {
			classList: {
				add: (c: string) => classes.add(c),
				remove: (c: string) => classes.delete(c),
			},
		} as unknown as HTMLElement;

		adapter.syncElementClass(el, "lc-ind-f");
		expect(classes.has("lc-ind-f")).toBe(true);
		adapter.syncElementClass(el, "lc-ind-m");
		expect(classes.has("lc-ind-f")).toBe(false);
		expect(classes.has("lc-ind-m")).toBe(true);
		adapter.syncElementClass(el, "");
		expect(classes.has("lc-ind-m")).toBe(false);
	});
});

describe("IndicatorAdapter glyph properties (body style)", () => {
	const VS15 = "\uFE0E";

	beforeEach(() => {
		// @ts-expect-error - minimal document stub for unit tests
		global.document = {
			body: {
				style: {
					setProperty: vi.fn(),
					removeProperty: vi.fn(),
				},
			},
		};
	});

	afterEach(() => {
		// @ts-expect-error
		delete global.document;
		vi.restoreAllMocks();
	});

	it("appends VS15 to a plain sword glyph in --lc-ind-m", () => {
		const host = new FakeHost();
		host.settings.indicatorMaleGlyph = "⚔";
		const style = (
			global.document as { body: { style: Record<string, ReturnType<typeof vi.fn>> } }
		).body.style;
		makeAdapter(host);
		expect(style.setProperty).toHaveBeenCalledWith("--lc-ind-m", `"⚔${VS15}"`);
	});

	it("does not double VS15 when the glyph already contains it", () => {
		const host = new FakeHost();
		host.settings.indicatorMaleGlyph = `⚔${VS15}`;
		const style = (
			global.document as { body: { style: Record<string, ReturnType<typeof vi.fn>> } }
		).body.style;
		makeAdapter(host);
		expect(style.setProperty).toHaveBeenCalledWith("--lc-ind-m", `"⚔${VS15}"`);
	});
});
