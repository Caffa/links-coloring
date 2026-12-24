/**
 * Minimal Obsidian runtime stub used only by tests, via the "obsidian" alias
 * in vitest.config.ts. It satisfies the value imports made by src/ modules
 * (Plugin, PluginSettingTab, Modal, Setting, MarkdownView) so that plugin
 * classes can be constructed and their event handlers exercised in vitest —
 * exactly the handler-capture style the existing makePlugin() tests use.
 */

/** Base class stub; registration methods are no-ops. */
export class Plugin {
	app: unknown;
	manifest: unknown;
	// Captured markdown post-processor callbacks: registerMarkdownPostProcessor
	// stores them here so tests can drive the reading-view coloring pass
	// (main.ts colorLinksInElement) directly.
	markdownPostProcessors: Array<(el: unknown, ctx: unknown) => void> = [];

	constructor(app: unknown, manifest: unknown) {
		this.app = app;
		this.manifest = manifest;
	}

	addCommand(_command: unknown): unknown {
		return null;
	}

	addSettingTab(_tab: unknown): void {}

	registerEditorExtension(_extension: unknown): void {}

	registerMarkdownPostProcessor(cb: unknown): void {
		this.markdownPostProcessors.push(cb as (el: unknown, ctx: unknown) => void);
	}

	registerDomEvent(_target: unknown, _type: string, _cb: unknown): void {}

	registerEvent(_eventRef: unknown): void {}

	registerInterval(_id: number): number {
		return _id;
	}

	async loadData(): Promise<unknown> {
		return null;
	}

	async saveData(_data: unknown): Promise<void> {}
}

export class PluginSettingTab {
	constructor(
		public app: unknown,
		public plugin: unknown,
	) {}
}

export class Modal {
	constructor(public app: unknown) {}
}

export class Setting {}

export class MarkdownView {}

/** Stub for obsidian's requireApiVersion: tests always take the newest API path. */
export function requireApiVersion(_version: string): boolean {
	return true;
}

/**
 * CM6 StateField stub — only used via view.state.field(editorInfoField) in
 * IndicatorAdapter.sourcePathFromView, which tests never invoke (no CM views
 * in vitest); the export just satisfies the module import.
 */
export const editorInfoField = {};
