import React, { act } from "react";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Chat } from "../components/chat.tsx";
import { isDictationActive } from "../components/dictation-state.ts";
import { KeyboardShortcuts } from "../components/keyboard-shortcuts.tsx";
import { PluginDictation, PluginStandardComposer } from "../components/plugin-composer.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import { DEFAULT_LIVE_VOICE, DEFAULT_OPENAI_LIVE_VOICE, LIVE_VOICES, OPENAI_LIVE_VOICES, type LiveAvailability } from "../src/core/contracts/live.ts";
import type { LhMessage, LiveClientEvent } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const lesson: LhMessage[] = [{
	id: "lesson", role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1,
	stopReason: "stop", content: [{ type: "text", text: "Synthetic lesson." }],
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
}];

const codex: LiveAvailability = { available: true, mode: "codex", voices: LIVE_VOICES, defaultVoice: DEFAULT_LIVE_VOICE };
const openai: LiveAvailability = { available: true, mode: "openai", voices: OPENAI_LIVE_VOICES, defaultVoice: DEFAULT_OPENAI_LIVE_VOICE };

// Only browser media and HTTP are synthetic. Mount the real Chat, keyboard
// dispatcher and independent plugin recorders in the same window.
async function fixture(t: TestContext) {
	const tracks: { enabled: boolean; stopped: boolean }[] = [];
	const state = {
		preflights: 0, uploads: 0, overlaps: 0, starts: 0, requests: 0,
		status: codex, statusReply: undefined as Promise<Response> | undefined,
		offers: [] as unknown[], media: [] as MediaStreamConstraints[], closed: [] as string[],
		offer: undefined as Promise<Response> | undefined, resume: undefined as Promise<Response> | undefined,
		close: undefined as Promise<Response> | undefined, permission: undefined as Promise<void> | undefined,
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
				Audio: class { pause() {} async play() {} }, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
				navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async (constraints: MediaStreamConstraints) => {
					state.media.push(constraints);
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
			if (url === "/api/live/status") return state.statusReply ?? Response.json(state.status);
			if (url === "/api/chats/one/live") {
				if (init?.method === "POST") {
					state.starts++;
					state.offers.push(JSON.parse(String(init.body)));
					return state.offer ?? Response.json({ liveId: `call-${state.starts}`, sdpAnswer: "answer" });
				}
				if (init?.method === "PATCH" && !JSON.parse(String(init.body)).paused) return state.resume ?? Response.json({});
				return Response.json({ transcript: [] });
			}
			if (url.startsWith("/api/chats/one/live?") && init?.method === "DELETE") {
				state.closed.push(url);
				return state.close ?? Response.json({});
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
	async function changeProvider(status: LiveAvailability, section: "agent" | "keys" = "agent") {
		state.status = status;
		await act(async () => { notifySettingsSaved(section); });
	}
	return { render: f.render, button, click, state, tracks, plugins, pluginWords, main, side, plugin, modD, chord, locked, changeProvider,
		emit: (event: LiveClientEvent) => act(async () => { events.onmessage!({ data: JSON.stringify(event) }); }) };
}

test("Agent saves change the picker and keep each provider's choice separate, including the endpoint", async t => {
	const f = await fixture(t);
	const picker = () => f.button("live-voice-picker").getAttribute("aria-label")!;
	const options = () => Array.from(f.button("live-voice-menu").querySelectorAll("button"));
	await f.click("live-voice-picker");
	await f.click(options().find((button) => button.textContent === "Breeze")!);
	await f.changeProvider(openai);
	assert.match(picker(), /Harema \(Japanese\).*GPT Live 1\.2.*OpenAI API/);
	await f.click("live-voice-picker");
	assert.match(f.button("live-voice-menu").textContent!, /GPT Live 1\.2.*OpenAI API/);
	assert.deepEqual(options().map((button) => button.textContent), ["Harema (Japanese)", "Shida (Japanese)", "Marin", "Cedar"]);
	await f.click(options()[1]!);
	await f.render(<><KeyboardShortcuts />{f.plugins}</>);
	await f.render(<><KeyboardShortcuts /><Chat chatId="one" title="Synthetic voice lesson" initialMessages={lesson} />{f.plugins}</>);
	assert.match(picker(), /Shida \(Japanese\)/, "the API voice survives a fresh composer mount");
	await f.changeProvider({ ...codex, mode: "endpoint" });
	assert.match(picker(), /Sol.*Custom/);
	await f.click("live-voice-toggle");
	await f.click("live-voice-stop");
	await f.changeProvider(codex);
	assert.match(picker(), /Breeze.*Codex/);
	await f.click("live-voice-toggle");
	await f.click("live-voice-stop");
	await f.changeProvider(openai);
	assert.match(picker(), /Shida \(Japanese\)/);
	await f.click("live-voice-toggle");
	assert.deepEqual(f.state.offers, [
		{ sdpOffer: "offer", voice: "sol", mode: "endpoint" },
		{ sdpOffer: "offer", voice: "breeze", mode: "codex" },
		{ sdpOffer: "offer", voice: "shida", mode: "openai" },
	]);
	assert.ok(f.state.media.every(({ audio, video }) => audio && !video));
});

test("stale provider or unavailable status prevents capture and a billed offer; a new click uses the reviewed provider", async t => {
	const f = await fixture(t);
	f.state.statusReply = Promise.resolve(new Response(null, { status: 503 }));
	await f.click("live-voice-toggle");
	assert.match(f.button("live-error-strip").textContent!, /confirm the Live Voice provider/);
	f.state.statusReply = undefined;
	f.state.status = openai;
	await f.click("live-voice-toggle");
	assert.match(f.button("live-error-strip").textContent!, /settings changed.*OpenAI API/);
	assert.equal(f.state.requests, 0);
	assert.equal(f.state.starts, 0);
	await f.click("live-voice-toggle");
	assert.deepEqual(f.state.offers, [{ sdpOffer: "offer", voice: "harema", mode: "openai" }]);
	await f.changeProvider(codex);
	assert.match(f.button("live-voice-phase").parentElement!.title, /Harema.*OpenAI API/);
	await f.click("live-voice-pause");
	f.state.resume = Promise.resolve(new Response(null, { status: 404 }));
	await f.click("live-voice-pause");
	assert.equal(f.state.starts, 1, "failed Resume cannot switch to a different provider");
	assert.equal(f.state.requests, 1);
	assert.match(f.button("live-error-strip").textContent!, /settings changed.*Codex/);
});

test("a removed voice and a provider conflict during signaling require review rather than silent fallback", async t => {
	const f = await fixture(t);
	await f.changeProvider(openai);
	f.state.status = { ...openai, voices: [{ value: "cedar", label: "Cedar" }], defaultVoice: "cedar" };
	await f.click("live-voice-toggle");
	assert.equal(f.state.requests, 0);
	assert.match(f.button("live-voice-picker").getAttribute("aria-label")!, /Cedar/);
	const offer = Promise.withResolvers<Response>();
	f.state.offer = offer.promise;
	await f.click("live-voice-toggle");
	f.state.status = codex;
	await act(async () => { offer.resolve(Response.json({ error: "Provider changed" }, { status: 409 })); });
	assert.deepEqual(f.state.offers, [{ sdpOffer: "offer", voice: "cedar", mode: "openai" }]);
	assert.equal(f.tracks[0]!.stopped, true);
	assert.match(f.button("live-error-strip").textContent!, /settings changed.*Codex/);
	assert.match(f.button("live-voice-picker").getAttribute("aria-label")!, /Sol.*Codex/);
});

test("key updates recover API-specific setup advice and a late status reply cannot overwrite the new provider", async t => {
	const f = await fixture(t);
	const older = Promise.withResolvers<Response>();
	f.state.statusReply = older.promise;
	await f.changeProvider(codex);
	f.state.statusReply = undefined;
	await f.changeProvider({ ...openai, available: false, reason: "not_connected" }, "keys");
	await act(async () => { older.resolve(Response.json(codex)); });
	assert.match(f.button("live-voice-picker").getAttribute("aria-label")!, /OpenAI API/);
	await f.click("live-voice-toggle");
	assert.equal(f.state.requests, 0);
	assert.match(f.button("live-error-strip").textContent!, /OpenAI API key.*Providers/);
	assert.doesNotMatch(f.button("live-error-strip").textContent!, /Codex/);
	await f.changeProvider(openai, "keys");
	assert.equal(f.button("live-error-strip"), null);
	f.state.offer = Promise.resolve(Response.json({ code: "not_connected" }, { status: 503 }));
	await f.click("live-voice-toggle");
	assert.match(f.button("live-error-strip").textContent!, /OpenAI API key/);
	assert.equal(f.tracks[0]!.stopped, true);
});

test("a provider switch during microphone permission cancels the offer; End closes an already submitted late call", async t => {
	const f = await fixture(t);
	const permission = Promise.withResolvers<void>();
	f.state.permission = permission.promise;
	await f.click("live-voice-toggle");
	await f.changeProvider(openai);
	await act(async () => { permission.resolve(); });
	assert.equal(f.state.starts, 0);
	assert.equal(f.tracks[0]!.stopped, true);
	const offer = Promise.withResolvers<Response>();
	f.state.offer = offer.promise;
	await f.click("live-voice-toggle");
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
	const close = Promise.withResolvers<Response>(); f.state.close = close.promise;
	f.state.resume = Promise.resolve(new Response(null, { status: 404 }));
	await f.click("live-voice-pause"); await f.locked("Connecting…");
	await act(async () => { close.resolve(Response.json({})); });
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

test("a late constraints failure cannot retry microphone access over a new dictation", async t => {
	const f = await fixture(t);
	const permission = Promise.withResolvers<void>(); f.state.permission = permission.promise;
	await f.click("live-voice-toggle"); await f.click("live-voice-stop");
	f.state.permission = undefined;
	await f.chord(f.main());
	await act(async () => { permission.reject(new DOMException("Unsupported", "OverconstrainedError")); });
	assert.equal(f.state.requests, 2, "no fallback microphone request after End");
	assert.equal(f.state.overlaps, 0);
	await f.chord(f.main()); assert.equal(f.main().textContent, "spoken words");
});
