import { useMemo } from "react";
import { createCodePlugin, type CodeHighlighterPlugin } from "@streamdown/code";
import type { PluginConfig } from "streamdown";
import type { BundledTheme } from "shiki";
import { useAppearance } from "@/components/settings/appearance";
import { syntaxThemePair } from "@/src/core";

// Code blocks follow the theme (core/themes.ts syntaxThemePair): a preset
// with a Shiki twin gets a code plugin built for it (one per Shiki theme,
// shared by every message); Default, imported themes and presets without a
// twin keep the original github pair. Streamdown reads the code plugin's
// themes, not its `shikiTheme` prop, so the choice has to be the plugin.
const codePlugins = new WeakMap<[string, string], CodeHighlighterPlugin>();

// The names are checked against Shiki's bundled themes in tests/theme-palettes.test.ts.
function codePluginFor(pair: [string, string]): CodeHighlighterPlugin {
	let plugin = codePlugins.get(pair);
	if (!plugin) codePlugins.set(pair, (plugin = createCodePlugin({ themes: pair as [BundledTheme, BundledTheme] })));
	return plugin;
}

/** `base` with its code plugin swapped for the active theme's Shiki theme
 *  (`base` itself when the theme draws code in the original colors). */
export function useThemedPlugins(base: PluginConfig): PluginConfig {
	const pair = syntaxThemePair(useAppearance().activeTheme.id);
	const code = pair ? codePluginFor(pair) : undefined;
	return useMemo(() => (code ? ({ ...base, code } as PluginConfig) : base), [base, code]);
}
