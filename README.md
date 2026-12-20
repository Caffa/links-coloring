# Link Colorer

This plugin automatically colors your internal links based on what they say. `[[Apple]]` will always appear in the same color every time you type it, helping you visually tell different things apart.

<img width="1256" height="628" alt="14405" src="https://github.com/user-attachments/assets/5f30f169-3a4e-44a7-8896-c9c935e53b2c" />

I use this for fiction writing since each character is a different link (I use various complements together with this)

## Features

- **Consistent colors:** `[[Obsidian]]` will always be the same specific shade of purple, no matter where it appears.
- **Live preview:** Colors show up instantly as you type.
- **Mobile:** Works on mobile, in both Live Preview and reading mode.
- **Smart links:** In `[[Apple|Fruit]]`, the word "Fruit" gets colored based on "Apple" so the concept looks the same.
- **Ignore prefixes:** Option to ignore organizing bits. If enabled, `[[Char - Charlus Potter]]` gets the same color as `[[Charlus Potter]]`.
- **Color themes:** Pick from Dracula, Solarized, Nord, Gruvbox, Synthwave, One Dark, and more.
- **Works with light and dark mode:** Colors automatically adjust so they're easy to read.
- **Gender indicators:** A small glyph (default ❀ female / ⚔ male, configurable in settings) shown before internal links whose target note matches configured filename prefixes and has a gender field; it inherits the link's colour.

## Screenshots

![Links pointing to non-existent pages stay grey and dull, while existing links such as [[Book - Meditations]] and [[Source - Deep Work]] get their own colours](images/demo-nonexistent-links-grey.png)

![A real Zettelkasten note where long link names each keep their own colour](images/demo-zettelkasten-links.png)

![A fiction scene where character names carry optional gender glyphs (❀ / ⚔)](images/demo-fiction-gender-glyphs.png)

## Setup

Go to **Settings > Link Colorer**.

### Pick a color theme

Choose from different color schemes:

- **Vibrant:** Bright colors that really stand out.
- **Pastel:** Softer, easier on the eyes.
- **Theme colors:** Matches popular editor themes like Dracula and Nord.

The settings menu shows you what the colors look like.

### Ignore prefixes

- **Default:** On
- **How it works:** If your notes use a structure like `[[Category - Note Name]]`, the plugin ignores the first part.
    - `[[Char - Charlus]]` → Colors based on "Charlus"
    - `[[Loc - Hogwarts]]` → Colors based on "Hogwarts"

### Glyph background (--lc-ind-bg)

By default the gender glyph is see-through: it shows whatever shows behind it. To match a Dynamic Highlights rule that paints sentence backgrounds, set the variable in a CSS snippet — preferably scoped to that rule's highlight class, since the variable inherits down the DOM and only glyphs inside those highlighted ranges get tinted (the plugin's `var(--lc-ind-bg, transparent)` fallback keeps every other glyph transparent):

```css
.Dialogue { --lc-ind-bg: color-mix(in hsl, var(--background-primary-alt) 84%, rgb(var(--mono-rgb-100))); }
```

One colour per highlight class — repeat one rule per class (each class tints its own glyphs with its own colour). If you'd rather not scope, the blunt global form tints every glyph — even ones outside highlighted text:

```css
body { --lc-ind-bg: color-mix(in hsl, var(--background-primary-alt) 84%, rgb(var(--mono-rgb-100))); }
```

This applies in Live Preview / Source mode only; in Reading view the glyph stays transparent because Dynamic Highlights paints nothing there. The example's `color-mix(...)` needs a recent Obsidian/Chromium (111+); if unsupported, the declaration is ignored and the glyph simply stays transparent (benign fallback).

## Public API for other plugins

Other plugins can ask Link Colorer for the color of a link. The result is exact for links Link Colorer has already colored; otherwise it is computed deterministically from the text hash (matching what Live Preview will paint first). API calls never mutate the color cache, usage stats, or collision statistics. Consumers should refresh on the `link-colorer:recolor` workspace event.

```js
// Poll-safe: the plugin may be lazy-loaded, so check before calling.
const plugin = app.plugins.plugins['link-colorer'];
const api = plugin?.getApi?.();
if (api?.isReady?.()) {
  const color = api.getColorForLink('Char - B'); // e.g. "#a1b2c3"
}
```

You can also read `window.linkColorerApi` once the plugin has loaded. The same object is assigned there and removed when the plugin unloads, so consumers can poll without holding a plugin reference.

```js
const api = window.linkColorerApi;
if (api?.isReady?.()) {
  api.getColorForLink('Char - B');
}
```

### API surface

```ts
interface LinkColorerApi {
  version: 1;
  isReady(): boolean;
  getColorForLink(text: string): string | null;          // hex like #a1b2c3
  // Optional additions (still API v1 — probe with ?. if you support older builds):
  getDisplayColorForLink?(text: string, options?: {
    sourcePath?: string | null;  // page to consult; undefined = active file, null = skip
    cachedOnly?: boolean;        // never predict: null on a total miss
  }): string | null;
  getPageColors?(sourcePath?: string | null): ReadonlyMap<string, string>;
  getColorRevision?(): number;
  getColorsForLinks(texts: string[]): Record<string, string | null>;
  onRecolor(cb: () => void | Promise<void>): () => void;
}
```

- `getColorForLink` returns `null` for empty/whitespace input, missing settings, or any unexpected failure. It never throws.
- `getDisplayColorForLink` returns the exact color the link is painted with on a page — per-page collision repair included. It consults the page-color registry first (recorded from the plugin's full-page paint passes; probes the exact link target, then a path's basename, then the prefix-stripped cleaned form), then the cached base color, then the deterministic prediction. `sourcePath: undefined` uses the workspace's active file; `sourcePath: null` skips the registry. Pure read: never mutates caches, usage stats, or collision statistics.
- `getPageColors` returns the raw link target → painted color map recorded for one page (copy; empty when nothing was painted yet).
- `getColorRevision` is a monotonic counter that changes when the cached base colors go stale — peers can poll it instead of rebuilding on every event. Note the page-color registry is intentionally not covered by it: re-read display colors on each `link-colorer:recolor` event.
- `getColorsForLinks` is a batch convenience that calls `getColorForLink` for each entry.
- `onRecolor` registers a callback that runs when colors are recalculated. It returns an unsubscribe function that removes just that callback — call it before re-registering (e.g. on every refresh) so handlers don't stack up. The plugin still cleans up any surviving handler on unload, so ignoring the return value keeps working:

  ```js
  const unsubscribe = api.onRecolor(() => refreshColors());
  // Later (e.g. on your own unload):
  unsubscribe();
  ```

### Recolor events

The plugin fires `link-colorer:recolor` on the workspace with a stable payload. Reasons: `settings` (a color-affecting setting changed), `reroll` (seed shuffled — command, folder re-roll, or the settings buttons), `auto-reroll` (threshold triggered), `page-update` (a page's recorded display colors became available or changed — debounced; the moment to re-read `getDisplayColorForLink`/`getPageColors`), and `theme` (light/dark theme switch). Every event fires only after the plugin's color caches have repopulated, so event handlers can read colors immediately:

```js
app.workspace.on('link-colorer:recolor', ({ reason }) => {
  // reason is 'settings' | 'reroll' | 'auto-reroll' | 'page-update' | 'theme'
});
```

Events are emitted from settings updates (reason `settings`), the **Reroll Colors** command, the auto-reroll path (reason `auto-reroll`), **Shuffle all colors**, **Reset color cache**, and folder-based rerolls (reason `reroll`).

Theme switches recompute all colors silently without emitting an event: the plugin listens to Obsidian's own `css-change` internally. Consumers should either re-poll `getColorForLink` when they see Obsidian's `css-change`, or register their own listener:

```js
app.workspace.on('css-change', () => refreshColors());
```

## Notes

It ignores embeds (the `![[link]]` format).

- Colors are repaired against every unique target on the page, cached per view, so shades stay stable while you scroll; typed or removed links re-repair automatically.
- Mobile: plugin enablement is per-device. If you sync or reinstall the plugin on another device (e.g. a phone), it starts disabled there — until you enable it in **Settings > Community plugins**, you won't see any link colors at all.
- As of v2.1.1, rerolling or shuffling colors repaints every open pane immediately (all Live Preview views, popout windows, and mobile), so colors apply without needing to interact with each view.

## Installation

1.  Download the latest release from the Releases tab.
2.  Extract the files (`main.js`, `manifest.json`, `styles.css`) into your vault: `.obsidian/plugins/link-colorer/`.
3.  Reload the app.
4.  Go to **Settings > Community plugins** and enable **Link Colorer**.

## Contributing

Have a favorite color palette you'd like added? Feel free to open a pull request or an issue.

## Support

If you find this useful and want to support me, I'd really appreciate a coffee on [Ko-fi](https://ko-fi.com/pamelawang_mwahacookie). Even more, I'd love if you contributed color palettes to the project.

Thanks, and happy writing!

## License

[GPL-3.0](LICENSE)
