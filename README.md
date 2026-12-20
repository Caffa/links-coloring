# Link Colorer

This plugin automatically colors your internal links based on what they say. `[[Apple]]` will always appear in the same color every time you type it, helping you visually tell different things apart.

<img width="1256" height="628" alt="14405" src="https://github.com/user-attachments/assets/5f30f169-3a4e-44a7-8896-c9c935e53b2c" />

I use this for fiction writing since each character is a different link (I combine it with other link plugins).

Made by [Pamela Wang](https://github.com/Caffa).

## Features

- **Consistent colors:** `[[Obsidian]]` will always be the same specific shade of purple, no matter where it appears.
- **Live preview:** Colors show up instantly as you type.
- **Mobile:** Works on mobile, in both Live Preview and reading mode.
- **Smart links:** In `[[Apple|Fruit]]`, the word "Fruit" gets colored based on "Apple" so the concept looks the same.
- **Ignore prefixes:** Option to ignore organizing bits. If enabled, `[[Char - Charlus Potter]]` gets the same color as `[[Charlus Potter]]`.
- **Color themes:** Pick from Dracula, Solarized, Nord, Gruvbox, Synthwave, One Dark, and more.
- **Works with light and dark mode:** Colors automatically adjust so they're easy to read.
- **Gender indicators:** A small glyph (default ❀ female / ⚔ male — changeable in settings) shown before links to notes that (a) start with a configured prefix (default `Char - `) and (b) have `gender` set (a YAML property like a `gender: Female` field, or a Dataview inline `gender:: Female`). Notes without both show no glyph. Find it in Settings → Link Colorer → Fiction writing.

## Screenshots

![Links pointing to non-existent pages stay grey and dull, while existing links such as [[Book - Meditations]] and [[Source - Deep Work]] get their own colours](images/demo-nonexistent-links-grey.png)

![A real Zettelkasten note where long link names each keep their own colour](images/demo-zettelkasten-links.png)

![A fiction scene where character names carry optional gender glyphs (❀ / ⚔)](images/demo-fiction-gender-glyphs.png)

## Setup

Go to **Settings > Link Colorer**.

### Pick a color palette

Pick a palette from the **Color palette** dropdown — one list, from bright to soft and dark theme styles, such as Vibrant, Dusty alternating, Dracula, Nord, Gruvbox, Catppuccin, and Onedark. The live preview in settings shows each choice.

### Ignore prefixes

- **Default:** On
- **How it works:** If your notes use a structure like `[[Category - Note Name]]`, the plugin ignores the first part.
    - `[[Char - Charlus]]` → Colors based on "Charlus"
    - `[[Loc - Hogwarts]]` → Colors based on "Hogwarts"

## Documentation

- **For developers** — read or set link colors from another plugin: [Public API](docs/api-for-plugins.md)
- **For CSS customization** — style the gender glyphs: [Glyph styling](docs/glyph-styling.md)
- Palette color science: [Perceptual palettes](docs/perceptual-palettes.md)

## Notes

It ignores embeds (the `![[link]]` format).

- Colors stay steady while you scroll: each link's shade is checked and fixed once the page settles, and adding or deleting a link triggers a fresh pass automatically.
- Mobile: plugin enablement is per-device. If you sync or reinstall the plugin on another device (e.g. a phone), it starts disabled there — until you enable it in **Settings > Community plugins**, you won't see any link colors at all.
- As of v2.1.1, rerolling or shuffling colors updates every open window instantly — no need to click each view.

## Installation

1.  Download the latest release from [Releases](https://github.com/Caffa/links-coloring/releases).
2.  Extract the files (`main.js`, `manifest.json`, `styles.css`) into your vault: `.obsidian/plugins/link-colorer/`.
3.  Reload the app.
4.  Go to **Settings > Community plugins** and enable **Link Colorer**.

## Contributing

Have a favorite color palette you'd like added? Feel free to open a pull request or an [issue](https://github.com/Caffa/links-coloring/issues).

## Support

If you find this useful and want to support me, I'd really appreciate a coffee on [Ko-fi](https://ko-fi.com/pamelawang_mwahacookie). Even more, I'd love if you contributed color palettes to the project.

Thanks, and happy writing!

## License

[GPL-3.0](LICENSE)
