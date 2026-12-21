import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import { MenuPortalHost } from "../components/menu-shell.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { LiveCaptionStrip, LiveVoiceBar, formatLiveTranscriptText, type LiveVoiceController } from "../components/live-voice.tsx";
import { StatsBar } from "../components/stats-bar.tsx";
import { LIVE_VOICES, OPENAI_LIVE_VOICES, isLiveVoice } from "../src/core/contracts/live.ts";

function mockLive(overrides: Partial<LiveVoiceController> = {}): LiveVoiceController {
	return {
		available: true,
		mode: "codex",
		voices: LIVE_VOICES,
		phase: "listening",
		active: true,
		paused: false,
		muted: false,
		voice: "sol",
		transcript: null,
		transcriptHistory: [],
		error: null,
		setVoice: () => {},
		start: async () => {},
		stop: async () => {},
		togglePause: async () => {},
		toggleMute: () => {},
		clearError: () => {},
		clearTranscript: () => {},
		...overrides,
	};
}

test("Live identifies API billing and the Japanese voice before and during connection", () => {
	const live = mockLive({ mode: "openai", voices: OPENAI_LIVE_VOICES, voice: "harema", active: false, phase: "idle" });
	const idle = renderToStaticMarkup(<InteractionLayersProvider><LiveVoiceBar live={live} /></InteractionLayersProvider>);
	assert.match(idle, /aria-label="Choose live voice \(Harema \(Japanese\) · GPT Live 1\.2 · OpenAI API\)"/);
	assert.match(idle, /aria-label="Start live voice \(GPT Live 1\.2 · OpenAI API\)"/);
	const connecting = renderToStaticMarkup(<LiveCaptionStrip live={{ ...live, active: true, phase: "connecting" }} />);
	assert.match(connecting, /Connecting to GPT Live 1\.2 · OpenAI API/);
	assert.doesNotMatch(connecting, /Codex/);
	for (const id of ["sol", "harema", "shida", "marin", "cedar"]) assert.ok(isLiveVoice(id));
	for (const id of ["Harema", "invalid", null, 1]) assert.equal(isLiveVoice(id), false);
});

test("the voice menu escapes the clipped mic lane; its options, Escape and outside dismissal still work", async () => {
	const dom = parseHTML('<html><body><div id="session"><div id="lane" style="overflow:clip"></div></div></body></html>');
	const globals = { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restore = installModalDom(dom);
	const session = dom.document.getElementById("session")!;
	const root = createRoot(dom.document.getElementById("lane")!);
	const selected: string[] = [];
	const live = mockLive({ active: false, phase: "idle", setVoice: value => selected.push(value) });
	const menu = () => session.querySelector<HTMLElement>('[data-testid="live-voice-menu"]');
	try {
		await act(async () => root.render(<InteractionLayersProvider>
			<MenuPortalHost.Provider value={{ current: session }}><LiveVoiceBar live={live} /></MenuPortalHost.Provider>
		</InteractionLayersProvider>));
		const trigger = session.querySelector<HTMLButtonElement>('[data-testid="live-voice-picker"]')!;
		await act(async () => trigger.click());
		assert.equal(menu()?.parentElement, session);
		assert.equal(trigger.getAttribute("aria-expanded"), "true");
		const choice = [...menu()!.querySelectorAll("button")].find(button => button.textContent === "Breeze")!;
		await act(async () => choice.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert.ok(choice.isConnected);
		await act(async () => choice.click());
		assert.deepEqual(selected, ["breeze"]);
		assert.equal(menu(), null);

		await act(async () => trigger.click());
		const escape = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
		await act(async () => menu()!.dispatchEvent(escape));
		assert.equal(menu(), null);
		assert.equal(document.activeElement, trigger);
		await act(async () => trigger.click());
		await act(async () => session.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
		assert.equal(menu(), null);
		assert.equal(trigger.getAttribute("aria-expanded"), "false");
		assert.deepEqual(selected, ["breeze"]);
	} finally {
		await act(async () => root.unmount());
		restore();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});

test("LiveCaptionStrip renders scrollable voice transcript history during and after a call", () => {
	const history = [
		{ role: "user" as const, turn: 1, text: "食べなかったはどういう意味？", final: true },
		{ role: "assistant" as const, turn: 1, text: "It means didn't eat — negative plus past.", final: false },
	];
	const activeHtml = renderToStaticMarkup(
		<LiveCaptionStrip live={mockLive({ active: true, transcript: history[1]!, transcriptHistory: history })} />,
	);
	assert.ok(activeHtml.includes('data-testid="live-transcript-list"'));
	assert.ok(activeHtml.includes('data-testid="live-transcript-entry-user-1"'));
	assert.ok(activeHtml.includes('data-testid="live-transcript-entry-assistant-1"'));
	assert.ok(activeHtml.includes("食べなかったはどういう意味？"));
	assert.ok(activeHtml.includes("It means didn&#x27;t eat — negative plus past."));
	assert.ok(activeHtml.includes('data-testid="live-transcript-copy"'));
	assert.ok(activeHtml.includes('data-testid="live-transcript-toggle"'));
	assert.ok(!activeHtml.includes('data-testid="live-transcript-dismiss"'));

	const endedHtml = renderToStaticMarkup(
		<LiveCaptionStrip live={mockLive({ active: false, phase: "idle", transcript: history[1]!, transcriptHistory: history })} />,
	);
	assert.ok(endedHtml.includes("Voice transcript (2 turns)"));
	assert.ok(endedHtml.includes('data-testid="live-transcript-dismiss"'));
	assert.equal(
		formatLiveTranscriptText(history),
		"You: 食べなかったはどういう意味？\n\nTutor: It means didn't eat — negative plus past.",
	);
});

test("LiveVoiceBar and LiveCaptionStrip render Pause/Resume states and Resume idle label when transcript persists", () => {
	const history = [
		{ role: "user" as const, turn: 1, text: "Let's practice ordering ramen.", final: true },
		{ role: "assistant" as const, turn: 1, text: "Sure! Say ラーメンをください.", final: true },
	];

	const idleFreshHtml = renderToStaticMarkup(
		<InteractionLayersProvider>
			<LiveVoiceBar live={mockLive({ active: false, phase: "idle" })} />
		</InteractionLayersProvider>,
	);
	assert.ok(idleFreshHtml.includes('aria-label="Start live voice"'));
	assert.ok(idleFreshHtml.includes(">Live<"));

	const idleResumeHtml = renderToStaticMarkup(
		<InteractionLayersProvider>
			<LiveVoiceBar live={mockLive({ active: false, phase: "idle", transcriptHistory: history })} />
		</InteractionLayersProvider>,
	);
	assert.ok(idleResumeHtml.includes('aria-label="Resume live voice"'));
	assert.ok(idleResumeHtml.includes(">Resume<"));

	const activeListeningHtml = renderToStaticMarkup(
		<InteractionLayersProvider>
			<LiveVoiceBar live={mockLive({ active: true, phase: "listening", paused: false })} />
		</InteractionLayersProvider>,
	);
	assert.ok(activeListeningHtml.includes('data-testid="live-voice-pause"'));
	assert.ok(activeListeningHtml.includes('aria-label="Pause live voice"'));
	assert.ok(activeListeningHtml.includes(">Pause<"));

	const activePausedHtml = renderToStaticMarkup(
		<InteractionLayersProvider>
			<LiveVoiceBar live={mockLive({ active: true, phase: "paused", paused: true })} />
		</InteractionLayersProvider>,
	);
	assert.ok(activePausedHtml.includes(">Paused<"));
	assert.ok(activePausedHtml.includes('aria-label="Resume live voice"'));
	assert.ok(activePausedHtml.includes(">Resume<"));

	const pausedStripEmptyHtml = renderToStaticMarkup(
		<LiveCaptionStrip live={mockLive({ active: true, phase: "paused", paused: true })} />,
	);
	assert.ok(pausedStripEmptyHtml.includes("Live voice paused — click Resume to continue."));

	const pausedStripHistoryHtml = renderToStaticMarkup(
		<LiveCaptionStrip live={mockLive({ active: true, phase: "paused", paused: true, transcriptHistory: history, transcript: history[1]! })} />,
	);
	assert.ok(pausedStripHistoryHtml.includes("Live transcript (2) · Paused"));
});

test("LiveVoiceBar uses container-scoped overflow-hidden layout so controls never wrap or bleed into StatsBar neighbors", () => {
	const html = renderToStaticMarkup(
		<InteractionLayersProvider>
			<LiveVoiceBar live={mockLive({ active: true, phase: "listening", voice: "sol" })} />
		</InteractionLayersProvider>,
	);
	const barTag = html.match(/<div[^>]*data-testid="live-voice-bar"[^>]*>/)?.[0] ?? "";
	assert.ok(barTag.includes("@container"), "expected @container on live-voice-bar");
	assert.ok(barTag.includes("overflow-hidden"), "expected overflow-hidden on live-voice-bar");
	assert.ok(barTag.includes("justify-between"), "expected justify-between on live-voice-bar");
	assert.ok(!barTag.includes("justify-center"), "justify-center overflows symmetrically when narrow");
	assert.ok(html.includes("whitespace-nowrap"));
	assert.ok(html.includes("@[250px]:inline"));
	assert.ok(html.includes("@[168px]:inline"));
	assert.ok(html.includes("@[322px]:inline"));

	const statsHtml = renderToStaticMarkup(
		<InteractionLayersProvider>
			<StatsBar
				turns={[]}
				chatId="chat_narrow"
				dictationSlot={<LiveVoiceBar live={mockLive({ active: true, phase: "listening", voice: "sol" })} />}
			/>
		</InteractionLayersProvider>,
	);
	const statsTag = statsHtml.match(/<div[^>]*data-testid="stats-bar"[^>]*>/)?.[0] ?? "";
	assert.ok(statsTag.includes("flex-wrap"), "StatsBar must wrap on narrow viewports so End never clips");
	assert.ok(statsHtml.includes("min-w-[7.5rem]"), "StatsBar dictationSlot must reserve minimum usable width before wrapping");
});
