/**
 * THE THEME PRESETS (themes wave 2, 2026-12-08): the named palettes behind
 * the Settings → Appearance picker. Data only; core/themes.ts turns each row
 * into a built-in Theme (id = the name's slug) and owns Default.
 *
 * Each row is 12 colors: the page (`background`), a raised panel (`surface`),
 * a hairline (`border`), the two text levels, the highlight (`accent`), the
 * three markdown inks and the three status colors. Names follow the
 * published palettes (Tokyo Night, Catppuccin, Nord, …). Where a published
 * ink is too faint to read on its own page, it is nudged just far enough to
 * reach WCAG AA (4.5:1) and keeps its hue: tests/theme-palettes.test.ts
 * pins the contrast of every row. Tokyo Night Day, Solarized Light and
 * Titanium start from the values Oh My Pi ships (surface, border and a few
 * inks are adjusted for this app). Tokyo Night shares Oh My Pi's page color
 * and hues but takes the upstream brighter text; Storm and Moon, and every
 * other family, follow the upstream palettes.
 *
 * `syntax` names the bundled Shiki theme that draws code blocks for the row
 * (omitted = the app's original github-light / github-dark pair, picked by
 * the theme's mode). Only dark presets with a twin carry one: the upstream
 * light Shiki themes put pale tokens on a pale page (1.6 to 2.7:1), so every
 * light preset keeps GitHub Light. tests/theme-palettes.test.ts measures
 * each twin's token colors on the code well.
 *
 * Existing presets (Catppuccin, Rosé Pine, Rosé Pine Dawn, Gruvbox Dark,
 * Ivory, Pastel, NvChad Onedark) keep their colors exactly; only the dark
 * ones gain `syntax`. Their ids are stored in settings records: never rename.
 * How they were picked (owner, 2026-11-04). Catppuccin: base/surface0/
 * surface1, mauve accent, lavender/pink/peach emphasis; Latte takes mantle/
 * surface0 instead, because surface0 on a light page reads as a heavy gray
 * slab, and Frappé's bold is flamingo. Rosé Pine: base/surface/highlight-
 * med, iris accent, iris/rose/gold emphasis. Gruvbox Dark: medium (bg0/
 * bg0_s/bg2) with the bright accents; orange accent, blue/purple/aqua
 * emphasis. Ivory: warm ivory page, terracotta accent, blue/green/clay
 * emphasis. Pastel: a gray-cream page with soft green, purple and orange
 * inks. NvChad Onedark: base46's onedark.
 */

import type { ThemeColors, ThemeMode } from "./themes.ts";

export interface ThemePalette {
	name: string;
	mode: ThemeMode;
	colors: ThemeColors;
	/** The bundled Shiki theme name for code blocks (absent = github by
	 *  mode). tests/theme-palettes.test.ts checks each is a real Shiki theme
	 *  of the same mode. */
	syntax?: string;
}

/** In picker order: families stay together; Default (core/themes.ts) comes first. */
export const THEME_PALETTES: readonly ThemePalette[] = [
	{
		name: "Tokyo Night", mode: "dark", syntax: "tokyo-night",
		colors: {
			background: "#1a1b26", surface: "#24283b", border: "#3b4261", text: "#c0caf5", textMuted: "#9aa5ce",
			accent: "#7aa2f7", bold: "#bb9af7", italic: "#7dcfff", code: "#ff9e64",
			error: "#f7768e", success: "#9ece6a", warning: "#e0af68",
		},
	},
	{
		name: "Tokyo Night Storm", mode: "dark", syntax: "tokyo-night",
		colors: {
			background: "#24283b", surface: "#2f3549", border: "#414868", text: "#c0caf5", textMuted: "#9aa5ce",
			accent: "#7aa2f7", bold: "#bb9af7", italic: "#7dcfff", code: "#ff9e64",
			error: "#f7768e", success: "#9ece6a", warning: "#e0af68",
		},
	},
	{
		name: "Tokyo Night Moon", mode: "dark", syntax: "tokyo-night",
		colors: {
			background: "#222436", surface: "#2f334d", border: "#444a73", text: "#c8d3f5", textMuted: "#9aa5ce",
			accent: "#82aaff", bold: "#c099ff", italic: "#86e1fc", code: "#ff966c",
			error: "#ff757f", success: "#c3e88d", warning: "#ffc777",
		},
	},
	{
		name: "Tokyo Night Day", mode: "light",
		colors: {
			background: "#e1e2e7", surface: "#d0d5e3", border: "#a8aecb", text: "#284fac", textMuted: "#4c5278",
			accent: "#2e7de9", bold: "#7847bd", italic: "#006385", code: "#8f4900",
			error: "#b80045", success: "#49652a", warning: "#755628",
		},
	},
	{
		name: "Catppuccin Latte", mode: "light",
		colors: {
			background: "#eff1f5", surface: "#e6e9ef", border: "#ccd0da", text: "#4c4f69", textMuted: "#6c6f85",
			accent: "#8839ef", bold: "#7287fd", italic: "#ea76cb", code: "#fe640b",
			error: "#d20f39", success: "#40a02b", warning: "#df8e1d",
		},
	},
	{
		name: "Catppuccin Frappé", mode: "dark", syntax: "catppuccin-frappe",
		colors: {
			background: "#303446", surface: "#414559", border: "#51576d", text: "#c6d0f5", textMuted: "#a5adce",
			accent: "#ca9ee6", bold: "#eebebe", italic: "#f4b8e4", code: "#ef9f76",
			error: "#e78284", success: "#a6d189", warning: "#e5c890",
		},
	},
	{
		name: "Catppuccin Macchiato", mode: "dark", syntax: "catppuccin-macchiato",
		colors: {
			background: "#24273a", surface: "#363a4f", border: "#494d64", text: "#cad3f5", textMuted: "#a5adcb",
			accent: "#c6a0f6", bold: "#b7bdf8", italic: "#f5bde6", code: "#f5a97f",
			error: "#ed8796", success: "#a6da95", warning: "#eed49f",
		},
	},
	{
		name: "Catppuccin Mocha", mode: "dark", syntax: "catppuccin-mocha",
		colors: {
			background: "#1e1e2e", surface: "#313244", border: "#45475a", text: "#cdd6f4", textMuted: "#a6adc8",
			accent: "#cba6f7", bold: "#b4befe", italic: "#f5c2e7", code: "#fab387",
			error: "#f38ba8", success: "#a6e3a1", warning: "#f9e2af",
		},
	},
	{
		name: "Rosé Pine", mode: "dark", syntax: "rose-pine",
		colors: {
			background: "#191724", surface: "#1f1d2e", border: "#403d52", text: "#e0def4", textMuted: "#908caa",
			accent: "#c4a7e7", bold: "#c4a7e7", italic: "#ebbcba", code: "#f6c177",
			error: "#eb6f92", success: "#9ccfd8", warning: "#f6c177",
		},
	},
	{
		name: "Rosé Pine Moon", mode: "dark", syntax: "rose-pine-moon",
		colors: {
			background: "#232136", surface: "#2a273f", border: "#44415a", text: "#e0def4", textMuted: "#918dab",
			accent: "#c4a7e7", bold: "#c4a7e7", italic: "#ea9a97", code: "#f6c177",
			error: "#eb6f92", success: "#9ccfd8", warning: "#f6c177",
		},
	},
	{
		name: "Rosé Pine Dawn", mode: "light",
		colors: {
			background: "#faf4ed", surface: "#fffaf3", border: "#dfdad9", text: "#575279", textMuted: "#797593",
			accent: "#907aa9", bold: "#907aa9", italic: "#d7827e", code: "#ea9d34",
			error: "#b4637a", success: "#56949f", warning: "#ea9d34",
		},
	},
	{
		name: "Gruvbox Dark", mode: "dark", syntax: "gruvbox-dark-medium",
		colors: {
			background: "#282828", surface: "#32302f", border: "#504945", text: "#ebdbb2", textMuted: "#a89984",
			accent: "#fe8019", bold: "#83a598", italic: "#d3869b", code: "#8ec07c",
			error: "#fb4934", success: "#b8bb26", warning: "#fabd2f",
		},
	},
	{
		name: "Gruvbox Light", mode: "light",
		colors: {
			background: "#fbf1c7", surface: "#ebdbb2", border: "#d5c4a1", text: "#3c3836", textMuted: "#665c54",
			accent: "#af3a03", bold: "#076678", italic: "#8f3f71", code: "#3b6e4f",
			error: "#9d0006", success: "#74700d", warning: "#976311",
		},
	},
	{
		name: "Nord", mode: "dark", syntax: "nord",
		colors: {
			background: "#2e3440", surface: "#3b4252", border: "#4c566a", text: "#d8dee9", textMuted: "#a3b0c6",
			accent: "#88c0d0", bold: "#81a1c1", italic: "#b691af", code: "#d18a74",
			error: "#db838b", success: "#a3be8c", warning: "#ebcb8b",
		},
	},
	{
		name: "Dracula", mode: "dark", syntax: "dracula",
		colors: {
			background: "#282a36", surface: "#343746", border: "#44475a", text: "#f8f8f2", textMuted: "#a4abd6",
			accent: "#bd93f9", bold: "#ff79c6", italic: "#8be9fd", code: "#ffb86c",
			error: "#ff5555", success: "#50fa7b", warning: "#f1fa8c",
		},
	},
	{
		name: "Solarized Dark", mode: "dark", syntax: "solarized-dark",
		colors: {
			background: "#002b36", surface: "#073642", border: "#2a525e", text: "#eee8d5", textMuted: "#93a1a1",
			accent: "#268bd2", bold: "#2aa198", italic: "#8488cd", code: "#e8652e",
			error: "#e56663", success: "#859900", warning: "#b58900",
		},
	},
	{
		name: "Solarized Light", mode: "light",
		colors: {
			background: "#fdf6e3", surface: "#eee8d5", border: "#d3cbb0", text: "#073642", textMuted: "#576c74",
			accent: "#00756e", bold: "#5d60b2", italic: "#c32374", code: "#bb3e00",
			error: "#cd1f21", success: "#606f00", warning: "#846300",
		},
	},
	{
		name: "One Dark", mode: "dark", syntax: "one-dark-pro",
		colors: {
			background: "#282c34", surface: "#2c313a", border: "#3e4451", text: "#abb2bf", textMuted: "#9398a0",
			accent: "#61afef", bold: "#c678dd", italic: "#56b6c2", code: "#d19a66",
			error: "#e17079", success: "#98c379", warning: "#e5c07b",
		},
	},
	{
		name: "NvChad Onedark", mode: "dark", syntax: "one-dark-pro",
		colors: {
			background: "#1e222a", surface: "#282c34", border: "#42464e", text: "#abb2bf", textMuted: "#565c64",
			accent: "#61afef", bold: "#c882e7", italic: "#a3b8ef", code: "#e7c787",
			error: "#e06c75", success: "#98c379", warning: "#e7c787",
		},
	},
	{
		name: "One Light", mode: "light",
		colors: {
			background: "#fafafa", surface: "#f0f0f1", border: "#d9d9da", text: "#383a42", textMuted: "#696c77",
			accent: "#4078f2", bold: "#a626a4", italic: "#017baf", code: "#906201",
			error: "#da3020", success: "#40803f", warning: "#9b6a01",
		},
	},
	{
		name: "GitHub Dark", mode: "dark", syntax: "github-dark",
		colors: {
			background: "#0d1117", surface: "#161b22", border: "#30363d", text: "#c9d1d9", textMuted: "#8b949e",
			accent: "#58a6ff", bold: "#d2a8ff", italic: "#79c0ff", code: "#ffa657",
			error: "#f85149", success: "#3fb950", warning: "#d29922",
		},
	},
	{
		name: "GitHub Dark Dimmed", mode: "dark", syntax: "github-dark-dimmed",
		colors: {
			background: "#22272e", surface: "#2d333b", border: "#444c56", text: "#adbac7", textMuted: "#919ba6",
			accent: "#539bf5", bold: "#dcbdfb", italic: "#6cb6ff", code: "#f69d50",
			error: "#e7625b", success: "#57ab5a", warning: "#c69026",
		},
	},
	{
		name: "GitHub Light", mode: "light",
		colors: {
			background: "#ffffff", surface: "#f6f8fa", border: "#d1d9e0", text: "#1f2328", textMuted: "#59636e",
			accent: "#0969da", bold: "#8250df", italic: "#0550ae", code: "#953800",
			error: "#cf222e", success: "#1a7f37", warning: "#9a6700",
		},
	},
	{
		name: "Everforest Dark", mode: "dark", syntax: "everforest-dark",
		colors: {
			background: "#2d353b", surface: "#343f44", border: "#475258", text: "#d3c6aa", textMuted: "#a0aba3",
			accent: "#a7c080", bold: "#7fbbb3", italic: "#d699b6", code: "#e69875",
			error: "#e67e80", success: "#a7c080", warning: "#dbbc7f",
		},
	},
	{
		name: "Everforest Light", mode: "light",
		colors: {
			background: "#fdf6e3", surface: "#f4f0d9", border: "#d8d3ba", text: "#5c6a72", textMuted: "#637062",
			accent: "#7a8c00", bold: "#2f78a0", italic: "#b5468c", code: "#ab4d08",
			error: "#d03532", success: "#697801", warning: "#926900",
		},
	},
	{
		name: "Kanagawa Wave", mode: "dark", syntax: "kanagawa-wave",
		colors: {
			background: "#1f1f28", surface: "#2a2a37", border: "#43435a", text: "#dcd7ba", textMuted: "#93928a",
			accent: "#7e9cd8", bold: "#957fb8", italic: "#d27e99", code: "#ffa066",
			error: "#e46876", success: "#98bb6c", warning: "#e6c384",
		},
	},
	{
		name: "Kanagawa Dragon", mode: "dark", syntax: "kanagawa-dragon",
		colors: {
			background: "#181616", surface: "#282727", border: "#393836", text: "#c5c9c5", textMuted: "#889088",
			accent: "#8ba4b0", bold: "#8992a7", italic: "#a292a3", code: "#b6927b",
			error: "#c4746e", success: "#87a987", warning: "#c4b28a",
		},
	},
	{
		name: "Kanagawa Lotus", mode: "light",
		colors: {
			background: "#f2ecbc", surface: "#e5ddb0", border: "#cfc78e", text: "#545464", textMuted: "#636155",
			accent: "#4d699b", bold: "#624c83", italic: "#a54d6b", code: "#954f00",
			error: "#bf374a", success: "#5b7140", warning: "#8a5f00",
		},
	},
	{
		name: "Ayu Dark", mode: "dark", syntax: "ayu-dark",
		colors: {
			background: "#0b0e14", surface: "#11151c", border: "#2d3640", text: "#bfbdb6", textMuted: "#8a9199",
			accent: "#e6b450", bold: "#d2a6ff", italic: "#59c2ff", code: "#ff8f40",
			error: "#f07178", success: "#aad94c", warning: "#ffb454",
		},
	},
	{
		name: "Ayu Mirage", mode: "dark", syntax: "ayu-mirage",
		colors: {
			background: "#1f2430", surface: "#272d3b", border: "#3a465a", text: "#cccac2", textMuted: "#9aa0aa",
			accent: "#ffcc66", bold: "#dfbfff", italic: "#5ccfe6", code: "#ffad66",
			error: "#f28779", success: "#bae67e", warning: "#ffd173",
		},
	},
	{
		name: "Ayu Light", mode: "light",
		colors: {
			background: "#fcfcfc", surface: "#f3f4f5", border: "#d8dade", text: "#5c6166", textMuted: "#6d7074",
			accent: "#f26906", bold: "#8f5dc1", italic: "#1878bd", code: "#b54b15",
			error: "#e02828", success: "#5e7d00", warning: "#a3660c",
		},
	},
	{
		name: "Monokai", mode: "dark", syntax: "monokai",
		colors: {
			background: "#272822", surface: "#3e3d32", border: "#49483e", text: "#f8f8f2", textMuted: "#ada78f",
			accent: "#a6e22e", bold: "#ae81ff", italic: "#66d9ef", code: "#e6db74",
			error: "#fa4989", success: "#a6e22e", warning: "#fd971f",
		},
	},
	{
		name: "Night Owl", mode: "dark", syntax: "night-owl",
		colors: {
			background: "#011627", surface: "#0b2942", border: "#1d3b53", text: "#d6deeb", textMuted: "#7e97ac",
			accent: "#82aaff", bold: "#c792ea", italic: "#7fdbca", code: "#f78c6c",
			error: "#ef5350", success: "#addb67", warning: "#ffcb8b",
		},
	},
	{
		name: "Titanium", mode: "dark",
		colors: {
			background: "#151820", surface: "#1c212b", border: "#333a45", text: "#e8ecf4", textMuted: "#9ca3b0",
			accent: "#00b4ff", bold: "#dcbe73", italic: "#5cb8e6", code: "#00ff88",
			error: "#ff5963", success: "#00ff88", warning: "#ffb347",
		},
	},
	{
		name: "Ivory", mode: "light",
		colors: {
			background: "#faf9f5", surface: "#f0eee6", border: "#e0ddd2", text: "#3d3d3a", textMuted: "#83827d",
			accent: "#d97757", bold: "#3266c9", italic: "#3f8f6b", code: "#c4613f",
			error: "#c43d3d", success: "#3f8f6b", warning: "#b8822a",
		},
	},
	{
		name: "Pastel", mode: "light",
		colors: {
			background: "#f2f0e8", surface: "#e8e6dc", border: "#d6d3c6", text: "#4a4842", textMuted: "#8f8b80",
			accent: "#4f8a46", bold: "#4f8a46", italic: "#8a5cb5", code: "#b8623b",
			error: "#c0533f", success: "#4f8a46", warning: "#b8862c",
		},
	},
	{
		name: "Alabaster", mode: "light",
		colors: {
			background: "#f7f7f7", surface: "#ececec", border: "#d4d4d4", text: "#1a1a1a", textMuted: "#5c5c5c",
			accent: "#325cc0", bold: "#7a3e9d", italic: "#325cc0", code: "#397621",
			error: "#aa3731", success: "#3e8024", warning: "#8a5a00",
		},
	},
];
