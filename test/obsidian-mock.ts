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

	constructor(app: unknown, manifest: unknown) {
		this.app = app;
		this.manifest = manifest;
	}

	addCommand(_command: unknown): unknown {
		return null;
	}

	addSettingTab(_tab: unknown): void {}

	registerEditorExtension(_extension: unknown): void {}

	registerMarkdownPostProcessor(_cb: unknown): void {}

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

/**
 * CM6 StateField stub — only used via view.state.field(editorInfoField) in
 * IndicatorAdapter.sourcePathFromView, which tests never invoke (no CM views
 * in vitest); the export just satisfies the module import.
 */
export const editorInfoField = {};
