# Styling the gender glyphs with CSS

*Back to the [README](../README.md).*

The gender glyphs (❀ / ⚔) are small indicators shown before character links; they are configured in **Settings → Link Colorer → Indicators** and inherit the link's colour.

## Glyph background (--lc-ind-bg)

By default the gender glyph is see-through: it shows whatever shows behind it. To match a Dynamic Highlights rule that paints sentence backgrounds, set the variable in a CSS snippet — preferably scoped to that rule's highlight class, since the variable inherits down the DOM and only glyphs inside those highlighted ranges get tinted (the plugin's `var(--lc-ind-bg, transparent)` fallback keeps every other glyph transparent):

```css
.Dialogue { --lc-ind-bg: color-mix(in hsl, var(--background-primary-alt) 84%, rgb(var(--mono-rgb-100))); }
```

One colour per highlight class — repeat one rule per class (each class tints its own glyphs with its own colour). If you'd rather not scope, the blunt global form tints every glyph — even ones outside highlighted text:

```css
body { --lc-ind-bg: color-mix(in hsl, var(--background-primary-alt) 84%, rgb(var(--mono-rgb-100))); }
```

This applies in Live Preview / Source mode only; in Reading view the glyph stays transparent because Dynamic Highlights paints nothing there. The example's `color-mix(...)` needs a recent Obsidian/Chromium (111+); if unsupported, the declaration is ignored and the glyph simply stays transparent (benign fallback).

*Status: the scoped `.Dialogue` form was expected to work but is **not yet verified against a live Dynamic Highlights rule**; the global `body` form is the verified-working fallback. Live Preview / Source mode only.*

## Style hooks reference

| Hook | Type | What it does |
| --- | --- | --- |
| `.lc-ind-f` / `.lc-ind-m` | classes | Added by the decoration pipeline to the mark spans and `<a>` elements that render the female / male glyph (via `::before`). |
| `--lc-ind-f` / `--lc-ind-m` | CSS custom properties | Quoted `content` strings on `<body>`, maintained by the plugin; absent → `none`, so no glyph box renders. |
| `--lc-ind-bg` | CSS custom property | Glyph background colour, read with a `transparent` fallback. Only applied under `.cm-line` (see scoping below). |

- The plugin never sets a glyph colour: the marker inherits the link's colour (`currentColor`), so it works with every palette and theme.
- Selectors are scoped differently per view: background tint is applied to `.cm-line .lc-ind-f::before` / `.cm-line .lc-ind-m::before` (Live Preview / Source mode), while `.markdown-preview-view .lc-ind-f::before` / `.markdown-preview-view .lc-ind-m::before` (Reading view) only force `color: inherit !important` and keep the glyph transparent.
