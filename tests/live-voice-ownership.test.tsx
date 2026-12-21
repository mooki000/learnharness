import React, { act } from "react";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Chat } from "../components/chat.tsx";
import { isDictationActive } from "../components/dictation-state.ts";
import { KeyboardShortcuts } from "../components/keyboard-shortcuts.tsx";
import { PluginDictation, PluginStandardComposer } from "../components/plugin-composer.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { PAGE_AUDIO_EVENT } from "../components/live-voice.tsx";
import type { LhMessage, LiveClientEvent } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const lesson: LhMessage[] = [{
	id: "lesson", role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1,
	stopReason: "stop", content: [{ type: "text", text: "Synthetic lesson." }],
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
}];

// Only browser media and HTTP are synthetic. Mount the real Chat, keyboard
// dispatcher and independent plugin recorders in the same window.
async function fixture(t: TestContext) {
	const tracks: { enabled: boolean; stopped: boolean }[] = [];
	const state = {
		preflights: 0, uploads: 0, overlaps: 0, starts: 0, requests: 0,
		available: true, offers: [] as unknown[], closed: [] as string[], changes: [] as unknown[],
		offer: undefined as Promise<Response> | undefined, resume: undefined as Promise<Response> | undefined,
		permission: undefined as Promise<void> | undefined,
		/** So many changes never reach the server. */
		lose: 0,
	};
	const pluginWords: string[] = [];
	const plugins = <>
		<PluginStandardComposer composer={{ value: "", onChange() {}, onSend() {} }}
			dictation={{ onTranscript: text => { pluginWords.push(text); } }}
			model={{ value: undefined, onChange() {} }} thinking={{ model: undefined, value: "off", onChange() {} }} />
		<div id="standalone"><PluginDictation onTranscript={text => { pluginWords.push(text); }} /></div>
	</>;
	let events: LiveEvents;
	class LiveEvents {
		constructor() { events = this; }
		onmessage?: (message: { data: string }) => void;
		close() {}
	}
	class Peer {
		iceGatheringState = "complete";
		connectionState = "connected";
		addTrack() {} createDataChannel() {} close() {}
		async createOffer() { return { sdp: "offer" }; }
		async setLocalDescription() {} async setRemoteDescription() {}
	}
	class AudioGraph {
		state = "running"; destination = {};
		audioWorklet = { addModule: async () => {} };
		createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
	}
	class Worklet {
		port = {
			onmessage: (_event: { data: unknown }) => {},
			postMessage: () => {
				this.port.onmessage({ data: { type: "audio", buffer: new Int16Array([1, 2]) } });
				this.port.onmessage({ data: { type: "flushed" } });
			},
		};
		connect() {} disconnect() {}
	}
	const f = await mountPluginChrome({ activate() {} }, <><KeyboardShortcuts />
		<Chat chatId="one" title="Synthetic voice lesson" initialMessages={lesson} />{plugins}</>, {
		pathname: "/chat/one",
		prepareDom(dom) {
			const values = new Map<string, string>();
			const previous = new Map<string, PropertyDescriptor | undefined>();
			const proto = dom.window.HTMLElement.prototype;
			const properties = ["getAnimations", "offsetWidth"].map(key => [key, Object.getOwnPropertyDescriptor(proto, key)] as const);
			Object.defineProperty(proto, "getAnimations", { configurable: true, value: () => [] });
			Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
			for (const [key, value] of Object.entries({
				AudioContext: AudioGraph, AudioWorkletNode: Worklet, EventSource: LiveEvents, RTCPeerConnection: Peer,
				Audio: class { muted = false; pause() {} async play() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
				navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async () => {
					state.requests++;
					if (tracks.some(track => !track.stopped)) state.overlaps++;
					if (state.permission) await state.permission;
					const track = { enabled: true, stopped: false, stop() { this.stopped = true; } };
					tracks.push(track);
					return { getTracks: () => [track], getAudioTracks: () => [track] };
				} } },
				location: new URL("http://fixture/chat/one"),
				getSelection: () => ({ anchorNode: null, focusNode: null, anchorOffset: 0, focusOffset: 0, rangeCount: 0 }),
				localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) },
			})) {
				previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
				Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
			}
			return () => {
				for (const [key, descriptor] of properties) {
					if (descriptor) Object.defineProperty(proto, key, descriptor); else Reflect.deleteProperty(proto, key);
				}
				for (const [key, descriptor] of previous) {
					if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
				}
			};
		},
		fetch: async (input, init) => {
			const url = String(input);
			if (url === "/api/live/status") return Response.json({ available: state.available });
			if (url === "/api/chats/one/live") {
				if (init?.method === "POST") {
					state.starts++;
					{ const { sdpOffer: _offer, ...rest } = JSON.parse(String(init.body)); state.offers.push(rest); }
					return state.offer ?? Response.json({ liveId: `call-${state.starts}`, sdpAnswer: "answer" });
				}
				if (init?.method === "PATCH") {
					if (state.lose > 0) { state.lose--; throw new TypeError("network"); }
					const { liveId: _liveId, ...change } = JSON.parse(String(init.body));
					state.changes.push(change);
					return change.paused === false && state.resume ? state.resume : Response.json({});
				}
				return Response.json({ transcript: [], waiting: null });
			}
			if (url.startsWith("/api/chats/one/live?") && init?.method === "DELETE") {
				state.closed.push(url);
				return Response.json({});
			}
			if (url === "/api/settings") return Response.json({ settings: { version: 1, dictation: { engine: "parakeet" } }, dictationEngine: "parakeet" });
			if (url === "/api/stt/local") { state.preflights++; return Response.json({ model: { state: "ready" } }); }
			if (url === "/api/stt/transcribe/parakeet") { state.uploads++; return Response.json({ text: "spoken words" }); }
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			if (url === "/api/chats/one") return Response.json({ id: "one", messages: lesson });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			throw new Error(`Unexpected fixture request: ${url}`);
		},
	});
	t.after(f.close);
	const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
	const click = (target: string | HTMLElement) => f.click(typeof target === "string" ? button(target) : target);
	const main = () => document.querySelector<HTMLElement>('[data-testid="composer"] [data-file-path-input]')!;
	const side = () => document.querySelector<HTMLTextAreaElement>('[data-testid="side-thread-input"]')!;
	const plugin = () => document.querySelector<HTMLElement>('[data-plugin-standard-composer] [role="textbox"]')!;
	const modD = (target: HTMLElement) => {
		target.focus();
		target.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "d", code: "KeyD", metaKey: true }));
	};
	const chord = async (target: HTMLElement) => act(async () => { modD(target); });
	async function locked(phase: string) {
		assert.equal(button("live-voice-phase").textContent, phase);
		assert.equal(button("side-dictation-toggle").disabled, true);
		const before = state.preflights;
		await chord(main()); await chord(side()); await chord(plugin());
		for (const selector of ["[data-plugin-standard-composer]", "#standalone"]) {
			const control = document.querySelector<HTMLButtonElement>(`${selector} [data-testid="dictation-toggle"]`)!;
			assert.equal(control.disabled, true);
			await f.click(control);
		}
		assert.equal(state.preflights, before, `${phase}: even a keyboard start must not contact dictation`);
		assert.equal(isDictationActive(), false);
		assert.equal(state.overlaps, 0);
	}
	const pageAudio = (id: string, active: boolean) => act(async () => { window.dispatchEvent(Object.assign(new window.Event(PAGE_AUDIO_EVENT), { detail: { id, active } })); });
	return { render: f.render, button, click, state, tracks, plugins, pluginWords, main, side, plugin, modD, chord, locked, pageAudio,
		emit: (event: LiveClientEvent) => act(async () => { events.onmessage!({ data: JSON.stringify(event) }); }) };
}

test("without a key Live opens the settings instead of the microphone; adding one makes it work with the saved voice", async t => {
	const f = await fixture(t);
	f.state.available = false;
	await act(async () => { notifySettingsSaved("keys"); });
	await f.click("live-voice-toggle");
	assert.deepEqual([f.state.requests, f.state.starts], [0, 0]);
	f.state.available = true;
	await act(async () => { notifySettingsSaved("keys"); });
	await f.click("live-voice-picker");
	await f.click(Array.from(f.button("live-voice-menu").querySelectorAll("button")).find((button) => button.textContent === "Shida (Japanese)")!);
	await f.click("live-voice-toggle");
	assert.deepEqual(f.state.offers, [{ voice: "shida" }]);
});

test("the call waits while the page plays or records, and goes on by itself; the learner's own pause and mute stay", async t => {
	const f = await fixture(t);
	await f.pageAudio("early clip", true);
	await f.click("live-voice-toggle");
	assert.equal(f.button("live-voice-phase").textContent, "On hold", "a clip that was already playing holds the new call");
	assert.equal(f.tracks[0]!.enabled, false);
	await f.pageAudio("early clip", false);
	assert.deepEqual([f.button("live-voice-phase").textContent, f.tracks[0]!.enabled], ["Listening", true]);
	await f.pageAudio("clip", true); await f.pageAudio("recorder", true); await f.pageAudio("clip", false);
	assert.equal(f.button("live-voice-phase").textContent, "On hold", "until the last source is done");
	await f.click("live-voice-mute"); await f.pageAudio("recorder", false);
	assert.deepEqual([f.button("live-voice-phase").textContent, f.tracks[0]!.enabled], ["Muted", false]);
	await f.click("live-voice-mute"); await f.click("live-voice-pause");
	await f.pageAudio("clip", true); await f.pageAudio("clip", false);
	assert.deepEqual([f.button("live-voice-phase").textContent, f.tracks[0]!.enabled], ["Paused", false]);
	const [open, hold, pause, both] = [{ paused: false, held: false }, { paused: false, held: true }, { paused: true, held: false }, { paused: true, held: true }];
	assert.deepEqual(f.state.changes, [hold, open, hold, open, pause, both, pause], "the server always hears the whole state");
});

test("a release that gets lost on the way is sent again: the call does not stay on hold", async t => {
	const f = await fixture(t);
	await f.click("live-voice-toggle");
	await f.pageAudio("clip", true);
	f.state.lose = 1;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await f.pageAudio("clip", false);
	assert.equal(f.state.changes.length, 1);
	await act(async () => { t.mock.timers.tick(500); });
	t.mock.timers.reset();
	assert.deepEqual(f.state.changes.at(-1), { paused: false, held: false });
});

test("a call that ended because nobody used it says so, and End closes a call that was still starting", async t => {
	const f = await fixture(t);
	await f.click("live-voice-toggle");
	await f.emit({ type: "ended", quiet: true });
	assert.match(f.button("live-error-strip").textContent!, /ten quiet minutes/);
	const offer = Promise.withResolvers<Response>();
	f.state.offer = offer.promise;
	f.state.closed.length = 0;
	await f.click("live-voice-toggle");
	assert.equal(f.button("live-error-strip"), null, "a new call clears the old notice");
	await f.click("live-voice-stop");
	await act(async () => { offer.resolve(Response.json({ liveId: "late-call", sdpAnswer: "answer" })); });
	assert.deepEqual(f.state.closed, ["/api/chats/one/live?liveId=late-call"]);
});

test("Live cancels the side recorder before capture, then owns all shortcuts through connection, mute, pause and resume", async t => {
	const f = await fixture(t);
	await f.click("side-conversation-button");
	await f.chord(f.side());
	assert.equal(f.button("side-dictation-toggle").getAttribute("aria-pressed"), "true");
	const offer = Promise.withResolvers<Response>(); f.state.offer = offer.promise;
	await act(async () => {
		f.button("live-voice-toggle").click();
		f.modD(f.plugin()); // Same turn, before React can disable any controls.
	});
	assert.equal(f.tracks[0]!.stopped, true);
	assert.equal(f.state.uploads, 0, "Live cancels rather than finishing the side draft");
	assert.equal(f.state.preflights, 1);
	await f.locked("Connecting…");
	await f.click(document.querySelector<HTMLElement>('[aria-label="Dock side conversation"]')!);
	await act(async () => { offer.resolve(Response.json({ liveId: "first", sdpAnswer: "answer" })); });
	await f.locked("Listening");
	await f.emit({ type: "phase", phase: "working" }); await f.locked("Thinking…");
	await f.click("live-voice-mute"); await f.locked("Muted");
	await f.click("live-voice-pause"); await f.locked("Paused");
	await f.click("live-voice-pause"); await f.locked("Muted");
	assert.equal(f.tracks[1]!.enabled, false, "resume preserves the user's mute");
	await f.click("live-voice-mute"); assert.equal(f.tracks[1]!.enabled, true);
	await f.click("live-voice-stop"); assert.equal(f.tracks[1]!.stopped, true);
	assert.equal(f.button("side-dictation-toggle").disabled, false);
	await f.chord(f.side()); await f.click("side-dictation-toggle");
	assert.equal(f.side().value, "spoken words"); assert.equal(f.main().textContent, "");
	await f.chord(f.main()); await f.chord(f.main());
	assert.equal(f.main().textContent, "spoken words"); assert.equal(f.state.overlaps, 0);
});

test("Live cannot steal an independent plugin capture, even when both controls fire before the next commit", async t => {
	const f = await fixture(t);
	await act(async () => { f.modD(f.plugin()); f.button("live-voice-toggle").click(); });
	assert.equal(f.state.starts, 0); assert.equal(f.tracks.length, 1);
	assert.equal(f.button("live-voice-toggle").disabled, true);
	await f.chord(f.plugin());
	assert.deepEqual(f.pluginWords, ["spoken words"]);
	assert.equal(f.button("live-voice-toggle").disabled, false);
	await f.click("live-voice-toggle");
	await f.emit({ type: "transcript", entry: { role: "user", turn: 1, text: "An earlier turn", final: true } });
	await f.emit({ type: "ended" });
	assert.equal(f.button("live-voice-toggle").getAttribute("aria-label"), "Resume live voice");
	assert.equal(f.tracks[1]!.stopped, true);
	const standalone = () => document.querySelector<HTMLButtonElement>('#standalone [data-testid="dictation-toggle"]')!;
	assert.equal(standalone().disabled, false);
	await f.click(standalone()); await f.click(standalone());
	assert.deepEqual(f.pluginWords, ["spoken words", "spoken words"]);
});

test("failed Resume retains ownership while reconnecting; End invalidates a late Resume reply", async t => {
	const f = await fixture(t);
	await f.click("side-conversation-button"); await f.click("live-voice-toggle");
	await f.click("live-voice-pause");
	const again = Promise.withResolvers<Response>(); f.state.offer = again.promise;
	f.state.resume = Promise.resolve(new Response(null, { status: 404 }));
	await f.click("live-voice-pause"); await f.locked("Connecting…");
	await act(async () => { again.resolve(Response.json({ liveId: "second", sdpAnswer: "answer" })); });
	assert.equal(f.state.starts, 2); await f.locked("Listening");
	const resume = Promise.withResolvers<Response>(); f.state.resume = resume.promise;
	await f.click("live-voice-pause"); await f.click("live-voice-pause");
	await f.click("live-voice-stop"); await f.chord(f.side());
	await act(async () => { resume.resolve(new Response(null, { status: 404 })); });
	assert.equal(f.state.starts, 2, "a stale reconnect must not cancel newer speech");
	assert.equal(f.button("side-dictation-toggle").getAttribute("aria-pressed"), "true");
	await f.chord(f.side()); assert.equal(f.side().value, "spoken words");
});

test("startup failure and chat disposal release the mic; late permission cannot revive the old call", async t => {
	const f = await fixture(t);
	f.state.offer = Promise.resolve(Response.json({ error: "Unavailable" }, { status: 503 }));
	await f.click("live-voice-toggle");
	assert.match(f.button("live-error-strip").textContent!, /Unavailable/);
	assert.equal(f.tracks[0]!.stopped, true);
	await f.chord(f.main()); await f.chord(f.main()); assert.equal(f.main().textContent, "spoken words");
	const permission = Promise.withResolvers<void>(); f.state.permission = permission.promise;
	await f.click("live-voice-toggle");
	assert.equal(f.button("live-voice-phase").textContent, "Connecting…");
	await f.render(<><KeyboardShortcuts />{f.plugins}</>);
	f.state.permission = undefined;
	await f.chord(f.plugin());
	await act(async () => { permission.resolve(); });
	assert.equal(f.tracks[2]!.stopped, false, "plugin retains its microphone");
	assert.equal(f.tracks[3]!.stopped, true, "the late Live stream is discarded");
	assert.equal(f.state.starts, 1);
	await f.chord(f.plugin()); assert.deepEqual(f.pluginWords, ["spoken words"]);
});
