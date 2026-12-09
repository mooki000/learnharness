/**
 * The presets as a whole (themes wave 2): every theme defines every color
 * the app reads, every color token the stylesheet declares is covered by
 * the theme adapter, body text stays readable, and each preset's code-block
 * theme exists in Shiki and matches the preset's mode.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { bundledThemes, codeToTokens, type BundledLanguage, type BundledTheme } from "shiki";
import { BUILTIN_THEMES, DEFAULT_THEME, resolveTheme, syntaxThemePair, THEME_COLOR_KEYS, themeVars } from "../src/core/index.ts";

/** WCAG 2.x relative luminance of #rrggbb. */
function luminance(hex: string): number {
	const [r, g, b] = [1, 3, 5].map((i) => {
		const c = parseInt(hex.slice(i, i + 2), 16) / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio, 1 to 21. */
function contrast(a: string, b: string): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi! + 0.05) / (lo! + 0.05);
}

/** `fg` painted at `alpha` over `under`, as #rrggbb. */
function dim(fg: string, under: string, alpha: number): string {
	const channel = (i: number) => Math.round(parseInt(fg.slice(i, i + 2), 16) * alpha + parseInt(under.slice(i, i + 2), 16) * (1 - alpha));
	return `#${[1, 3, 5].map((i) => channel(i).toString(16).padStart(2, "0")).join("")}`;
}

/** The well the app paints under code (app/globals.css): the page color
 *  mixed with black in oklab, 14% on dark pages and 4% on light ones. */
function codeWell(background: string, mode: "dark" | "light"): string {
	const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	const [r, g, b] = [1, 3, 5].map((i) => linear(parseInt(background.slice(i, i + 2), 16) / 255)) as [number, number, number];
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const k = mode === "dark" ? 0.86 : 0.96;
	// Scaling oklab (L, a, b) by k scales the cone responses l, m, s the same way.
	const [lk, mk, sk] = [l * k, m * k, s * k];
	const rgb = [
		4.0767416621 * lk ** 3 - 3.3077115913 * mk ** 3 + 0.2309699292 * sk ** 3,
		-1.2684380046 * lk ** 3 + 2.6097574011 * mk ** 3 - 0.3413193965 * sk ** 3,
		-0.0041960863 * lk ** 3 - 0.7034186147 * mk ** 3 + 1.707614701 * sk ** 3,
	];
	const encode = (c: number) => Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
	return `#${rgb.map((c) => Math.min(255, Math.max(0, encode(c))).toString(16).padStart(2, "0")).join("")}`;
}

const CODE_SAMPLES: Array<[string, string]> = [
	["python", 'import os\nfrom typing import List\n\n@decorator\nclass Foo(Base):\n    # comment\n    def te_iru(self, verb: str, n: int = 3) -> List[str]:\n        """doc string"""\n        x = {"a": 1, "b": [True, None, 2.5]}\n        return verb[:-1] + "ている" if n > 2 else f"{verb}!"\n'],
	["typescript", '// a comment\nexport interface User { id: number; name?: string }\nconst re = /ab+c/g;\nasync function load<T>(url: string): Promise<T> {\n  const res = await fetch(url, { method: "GET" });\n  if (!res.ok) throw new Error(`bad ${res.status}`);\n  return (await res.json()) as T;\n}\n'],
	["json", '{ "name": "x", "n": 12, "ok": true, "list": [1, 2, null] }\n'],
	["bash", '# comment\nfor f in *.txt; do\n  echo "$f" | grep -i \'a\' > out.log\ndone\n'],
	["html", '<!-- c -->\n<div class="a" id="b"><span>Hi</span></div>\n'],
];

/** The presets that shipped before themes wave 2. Their colors are the
 *  owner's picks and stay as they were; only their body text is held to AA. */
const SHIPPED = [
	"default", "catppuccin-latte", "catppuccin-frappe", "catppuccin-macchiato", "catppuccin-mocha",
	"rose-pine", "rose-pine-dawn", "gruvbox-dark", "ivory", "pastel", "nvchad-onedark",
];

describe("every theme covers every color", () => {
	it("defines all 12 colors as #rrggbb", () => {
		for (const t of BUILTIN_THEMES) {
			assert.deepEqual(Object.keys(t.colors).sort(), [...THEME_COLOR_KEYS].sort(), t.id);
			for (const key of THEME_COLOR_KEYS) assert.match(t.colors[key], /^#[0-9a-f]{6}$/i, `${t.id}.${key}`);
		}
	});

	it("the adapter emits every color token the stylesheet declares as a literal", () => {
		const css = fs.readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
		const start = css.indexOf(":root,\n.dark {");
		const block = css.slice(start, css.indexOf("}", start));
		const literalTokens = [...block.matchAll(/(--[\w-]+):\s*#[0-9a-fA-F]{3,6};/g)].map((m) => m[1]!);
		assert.ok(literalTokens.length >= 20, "found the palette block");
		for (const t of BUILTIN_THEMES) {
			const vars = themeVars(t.colors, t.mode);
			for (const token of literalTokens) assert.match(vars[token] ?? "", /^#[0-9a-f]{6}$/i, `${t.id} ${token}`);
		}
	});
});

describe("contrast (WCAG AA = 4.5:1 for normal text)", () => {
	it("body text reads on the page and on raised surfaces, in every theme", () => {
		for (const t of BUILTIN_THEMES) {
			assert.ok(contrast(t.colors.text, t.colors.background) >= 4.5, `${t.id} text on background`);
			assert.ok(contrast(t.colors.text, t.colors.surface) >= 4.5, `${t.id} text on surface`);
		}
	});

	it("new themes also keep muted text, inks and status colors at AA, and the accent and border visible", () => {
		for (const t of BUILTIN_THEMES.filter((t) => !SHIPPED.includes(t.id))) {
			const c = t.colors;
			assert.ok(contrast(c.textMuted, c.background) >= 4.5, `${t.id} muted on background`);
			assert.ok(contrast(c.textMuted, c.surface) >= 4.5, `${t.id} muted on surface`);
			for (const ink of ["bold", "italic", "code", "error", "success", "warning"] as const) {
				assert.ok(contrast(c[ink], c.background) >= 4.5, `${t.id} ${ink} on background`);
			}
			assert.ok(contrast(c.accent, c.background) >= 3, `${t.id} accent on background`);
			assert.ok(contrast(c.border, c.background) >= 1.3, `${t.id} border on background`);
			// Inline code sits on the code well, a little darker than the page.
			assert.ok(contrast(c.code, codeWell(c.background, t.mode)) >= 4.5, `${t.id} code on the code well`);
			// The app dims quiet hints to 70% of the muted color (text-muted-foreground/70).
			// The best shipped light theme gives about 2.5:1 there; new themes do at least 2.6.
			for (const under of [c.background, c.surface]) {
				assert.ok(contrast(dim(c.textMuted, under, 0.7), under) >= 2.6, `${t.id} dimmed hint on ${under}`);
			}
		}
	});
});

describe("code-block themes", () => {
	it("each mapped Shiki theme exists and is dark exactly when the preset is; light presets keep GitHub Light", async () => {
		let mapped = 0;
		for (const t of BUILTIN_THEMES) {
			const pair = syntaxThemePair(t.id);
			if (!pair) continue;
			mapped++;
			assert.equal(t.mode, "dark", `${t.id}: only dark presets carry a Shiki twin`);
			assert.equal(pair[0], pair[1], `${t.id}: one theme fills both slots`);
			const load = (bundledThemes as Record<string, (() => Promise<{ default: { type?: string } }>) | undefined>)[pair[0]];
			assert.ok(load, `${t.id}: ${pair[0]} is a bundled Shiki theme`);
			assert.equal((await load()).default.type, t.mode, `${t.id}: ${pair[0]} matches the mode`);
		}
		assert.ok(mapped >= 15, `${mapped} presets draw their own code colors`);
	});

	it("code tokens stay readable on the code well: 3:1, comments and docstrings 2:1", async () => {
		for (const t of BUILTIN_THEMES) {
			const pair = syntaxThemePair(t.id);
			if (!pair) continue;
			const well = codeWell(t.colors.background, t.mode);
			for (const [lang, code] of CODE_SAMPLES) {
				const { tokens } = await codeToTokens(code, { lang: lang as BundledLanguage, theme: pair[0] as BundledTheme, includeExplanation: true });
				for (const token of tokens.flat()) {
					if (!token.content.trim() || !token.color) continue;
					const quiet = token.explanation?.some((e) => e.scopes.some((s) => /^comment|docstring|punctuation\.definition\.comment/.test(s.scopeName)));
					const ratio = contrast(token.color.slice(0, 7), well);
					assert.ok(ratio >= (quiet ? 2 : 3), `${t.id} ${lang} ${JSON.stringify(token.content)} ${token.color} is ${ratio.toFixed(2)}:1 on ${well}`);
				}
			}
		}
	});

	it("Default, imported and unknown themes keep the original github pair", () => {
		assert.equal(syntaxThemePair(DEFAULT_THEME.id), undefined);
		assert.equal(syntaxThemePair("my-ayu"), undefined);
		assert.equal(syntaxThemePair("gone"), undefined);
	});

	it("the same theme always gets the same pair, so a plugin built from it can be cached", () => {
		assert.equal(syntaxThemePair("tokyo-night"), syntaxThemePair("tokyo-night-storm"), "one Shiki theme, one pair");
		assert.equal(syntaxThemePair("nord"), syntaxThemePair("nord"));
	});
});

describe("a stored theme id that no longer exists", () => {
	it("falls back to Default without an error", () => {
		assert.equal(resolveTheme("a-theme-that-was-removed"), DEFAULT_THEME);
		assert.equal(resolveTheme("tokyo-night").id, "tokyo-night");
	});
});
