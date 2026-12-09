import React from "react";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_THEME } from "../src/core/index.ts";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { StatsBar } from "../components/stats-bar.tsx";
import { renderWithInteractionLayers } from "./interaction-layer-render.tsx";

(globalThis as Record<string, unknown>).React = React;

// The auto-hidden stats bar (appearance.autoHideStatsBar). Static markup runs
// no effects, so `data-shown` here is the render-time truth: only a hold from
// the page (dictation recording, a live call) can show the bar before any
// pointer, focus or touch has happened.
function render(autoHideStatsBar: boolean | undefined, keepShown?: boolean) {
	return renderWithInteractionLayers(
		<AppearanceProvider initialAppearance={autoHideStatsBar === undefined ? undefined : { autoHideStatsBar }} initialTheme={DEFAULT_THEME}>
			<StatsBar turns={[]} keepShown={keepShown} />
		</AppearanceProvider>,
	);
}

describe("stats bar auto-hide", () => {
	it("setting off (the default): the bar renders exactly as before, with no slot, clip or strip", () => {
		for (const html of [render(undefined), render(false), render(false, true)]) {
			assert.match(html, /data-testid="stats-bar"/);
			assert.ok(!html.includes("lh-stats-slot"));
			assert.ok(!html.includes("lh-stats-clip"));
			assert.ok(!html.includes("lh-stats-edge"));
		}
	});

	it("setting on: the bar is wrapped with its edge strip and starts hidden", () => {
		const html = render(true);
		assert.match(html, /class="lh-stats-slot" data-shown="false" data-testid="stats-bar-slot"/);
		assert.match(html, /<div class="lh-stats-edge" aria-hidden="true"><span><\/span><\/div>/);
		assert.match(html, /<div class="lh-stats-clip"><div data-testid="stats-bar"/);
	});

	it("setting on: a hold from the page (dictation, live call) shows the bar", () => {
		assert.match(render(true, true), /class="lh-stats-slot" data-shown="true"/);
		assert.match(render(true, false), /class="lh-stats-slot" data-shown="false"/);
	});
});
