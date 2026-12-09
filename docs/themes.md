# Themes

**Settings → Appearance → Theme** sets the app's UI palette. The picker lists the
themes in two groups, **Dark** and **Light**. Each card shows the theme's page
color, its text and accent, and six swatches: surface, bold, italic, code,
success and error. The chosen theme has a check mark and a frame. Click a card
and the whole app changes at once; the choice is saved with your other
appearance settings.

Default is the original dark palette and stays the default. The other presets:

- **Dark:** Tokyo Night, Tokyo Night Storm, Tokyo Night Moon, Catppuccin Frappé,
  Macchiato and Mocha, Rosé Pine, Rosé Pine Moon, Gruvbox Dark, Nord, Dracula,
  Solarized Dark, One Dark, NvChad Onedark, GitHub Dark, GitHub Dark Dimmed,
  Everforest Dark, Kanagawa Wave, Kanagawa Dragon, Ayu Dark, Ayu Mirage,
  Monokai, Night Owl and Titanium.
- **Light:** Tokyo Night Day, Catppuccin Latte, Rosé Pine Dawn, Gruvbox Light,
  Solarized Light, One Light, GitHub Light, Everforest Light, Kanagawa Lotus,
  Ayu Light, Ivory, Pastel and Alabaster.

Each theme declares whether it is dark or light. The app has no separate
"follow the system" switch: pick a dark or a light theme. If the saved theme
no longer exists, the app uses Default.

Code blocks in the dark presets are drawn in the matching syntax colors where the
palette has a twin (Tokyo Night, Catppuccin, Nord, Dracula, and so on). Default,
Titanium, every light theme and imported themes use the original GitHub code
colors for their mode: the upstream light syntax themes put pale colors on a
pale page and are hard to read.

The native window background follows the effective background, including your
override; native control symbols choose a contrasting ink. Mermaid diagrams
follow the theme's light/dark mode. Generated figures keep their own colors and
existing inversion controls. Plugins that use the app's CSS tokens inherit them;
plugin-specific palettes and artwork are not rewritten.

## Overriding single colors

The **Colors** block under the theme grid has one field per theme color. A filled
field wins over the active theme; an empty field uses the theme's value, shown in
its hint. Overrides are kept when you switch themes, so a background you like
survives a change of palette. **Reset all** clears every override.

`background`, `bold` and `italic` keep their pre-theme settings keys
(`appearance.background`, `mdRendering.boldColor`, `mdRendering.italicColor`), so
values set in older versions keep working.

## Theme files

**Export JSON** downloads the active theme with your overrides applied. Importing
that file back reproduces what is on screen. **Import JSON** accepts a file in this
shape:

```json
{
	"name": "My Theme",
	"mode": "dark",
	"colors": {
		"background": "#1e1e2e",
		"surface": "#313244",
		"border": "#45475a",
		"text": "#cdd6f4",
		"textMuted": "#a6adc8",
		"accent": "#cba6f7",
		"bold": "#b4befe",
		"italic": "#f5c2e7",
		"code": "#fab387",
		"error": "#f38ba8",
		"success": "#a6e3a1",
		"warning": "#f9e2af"
	}
}
```

All twelve colors are required, as `#rgb` or `#rrggbb` hex. `mode` is `"dark"` or
`"light"`. A file with a missing or invalid key is refused, and the error names
the key.

| Key | Where it shows |
|---|---|
| `background` | Page background |
| `surface` | Cards, popovers, inputs; hover states derive from it |
| `border` | Borders and input outlines |
| `text` | Body text |
| `textMuted` | Secondary text and hints |
| `accent` | Focus rings, toggles, the selected theme card |
| `bold` | **Bold** text in lessons |
| `italic` | *Italic* text in lessons |
| `code` | Inline `code` in lessons |
| `error` | Errors, wrong answers, destructive actions |
| `success` | Correct answers, connected states |
| `warning` | Warnings and partial states |

## Where custom themes live

Imported themes are saved as `<id>.json` in the `themes/` folder of the app data
directory (`data/themes/` in a development checkout, or under Electron `userData`
in the desktop app). The id is a slug of the name; a name that collides with an
existing theme gets a `-2`, `-3`… suffix. Preset ids are reserved.

Removing the active custom theme switches back to Default and keeps your overrides.
If the selected file is removed or becomes invalid outside the app, the UI falls
back to Default; the next appearance save also repairs the saved selection, so
font and other appearance edits remain available.
