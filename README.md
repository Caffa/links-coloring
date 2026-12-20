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

## Documentation

- **For developers** — read or set link colours from another plugin: [Public API](docs/api-for-plugins.md)
- **For CSS customization** — style the gender glyphs: [Glyph styling](docs/glyph-styling.md)
- Palette colour science: [Perceptual palettes](docs/perceptual-palettes.md)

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
