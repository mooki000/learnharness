import React, { act, useState } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Home } from "../components/home.tsx";
import { DraftShell } from "../components/new-session.tsx";
import { Chat } from "../components/chat.tsx";
import { PluginStandardComposer } from "../components/plugin-composer.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";
import type { LhMessage } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const error = "Fixture transcription failed";
class AudioGraph {
	state = "running"; destination = {};
	audioWorklet = { addModule: async () => {} };
	createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
}
class Worklet {
	port = {
		onmessage: (_event: { data: unknown }) => {},
		postMessage: (message: { type: string }) => {
			if (message.type === "flush") {
				this.port.onmessage({ data: { type: "audio", buffer: new Int16Array([1, 2]) } });
				this.port.onmessage({ data: { type: "flushed" } });
			}
		},
	};
	connect() {} disconnect() {}
}
const lesson: LhMessage[] = [{
	id: "question", role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1,
	stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	content: [{ type: "text", text: "Synthetic lesson." }, { type: "toolCall", id: "pending", name: "recall", arguments: { question: "Explain the result", correctAnswer: "Fixture" } }],
}];

async function fixture(pathname: string, component: React.ReactNode, messages = lesson, configured = false) {
	let resolveClip: ((response: Response) => void) | undefined;
	let uploads = 0, posts = 0, preparations = 0;
	const creations: unknown[] = [];
	const f = await mountPluginChrome({ activate(ctx) {
		ctx.registerSubmissionInterceptor({ id: "observe", intercept() { preparations++; return null; } });
	} }, component, {
		pathname,
		prepareDom(dom) {
			const values = new Map<string, string>();
			const previous = new Map<string, PropertyDescriptor | undefined>();
			for (const [key, value] of Object.entries({
				AudioContext: AudioGraph, AudioWorkletNode: Worklet, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
				navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
				location: new URL(`http://fixture${pathname}`),
				localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) },
			})) {
				previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
				Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
			}
			const prototype = dom.window.HTMLElement.prototype;
			const layout = ["offsetWidth", "getAnimations", "animate"].map(key => [key, Object.getOwnPropertyDescriptor(prototype, key)] as const);
			Object.defineProperty(prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
			Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
			Object.defineProperty(prototype, "animate", { configurable: true, value: () => ({ cancel() {}, finished: Promise.resolve() }) });
			return () => {
				for (const [key, descriptor] of layout) { if (descriptor) Object.defineProperty(prototype, key, descriptor); else Reflect.deleteProperty(prototype, key); }
				for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
			};
		},
		fetch: async (input, init) => {
			const url = String(input);
			if (url === "/api/settings") return Response.json({ settings: { version: 1, dictation: { engine: "parakeet" } }, dictationEngine: "parakeet" });
			if (url === "/api/stt/local") return Response.json({ model: { state: "ready" } });
			if (url === "/api/stt/transcribe/parakeet") {
				uploads++;
				const { promise, resolve } = Promise.withResolvers<Response>();
				resolveClip = resolve;
				return promise;
			}
			if (init?.method === "POST") {
				posts++;
				if (url === "/api/chats") creations.push(JSON.parse(String(init.body)));
				return Response.json({ message: "Fixture POST refused" }, { status: 500 });
			}
			if (url === "/api/models") {
				if (!configured) return Response.json({ providers: [], models: [], slots: {} });
				const model = { provider: "fixture", id: "test", name: "Test", input: ["text"], reasoning: false, supportedLevels: ["off"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
				const slot = { model: { provider: model.provider, id: model.id } };
				return Response.json({ providers: [{ id: model.provider, keyPresent: true }], models: [model], slots: { strong: slot, cheap: slot, vision: slot } });
			}
			if (url === "/api/chats/one") return Response.json({ id: "one", messages });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			if (url === "/api/chats") return Response.json({ chats: [] });
			if (url === "/api/graph") return Response.json({ propositions: [], chains: [], sessions: [] });
			if (url === "/api/graph/costs") return Response.json(null);
			throw new Error(`Unexpected fixture request: ${url}`);
		},
	});
	await act(async () => { notifySettingsSaved("dictation"); });
	return { ...f, creations, uploads: () => uploads, posts: () => posts, preparations: () => preparations,
		async settle(response = Response.json({ message: error }, { status: 502 })) {
			assert.ok(resolveClip, "continuation must first finish the actual recording");
			await act(async () => { resolveClip!(response); });
			resolveClip = undefined;
		},
		async dictate() {
			await f.click(f.document.querySelector<HTMLElement>('[data-testid="dictation-toggle"]')!);
			assert.ok(f.document.querySelector('[data-testid="dictation-bar"]'), "recording started");
		},
	};
}
function field(selector = "[data-file-path-input]") { return document.querySelector<HTMLElement>(selector)!; }
async function type(text: string, selector?: string) {
	await act(async () => { const editor = field(selector); editor.textContent = text; editor.dispatchEvent(new window.Event("input", { bubbles: true })); });
}
function expectFailure() { assert.ok(document.querySelector(`[aria-label="Dictation failed: ${error}"]`)); }
async function submitForm(button: HTMLButtonElement) {
	assert.equal(button.disabled, false);
	await act(async () => { button.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
}

test("Home aborts pending session creation and retains the typed draft on failed speech", async () => {
	const f = await fixture("/", <Home initialConfigured={false} rendering={false} />);
	try {
		await type("typed topic"); await f.dictate();
		await act(async () => { field().dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" })); });
		await f.settle(); expectFailure();
		assert.equal(field().textContent, "typed topic"); assert.equal(f.posts(), 0);
		assert.equal(document.querySelector('[role="dialog"]'), null, "no intercepted setup navigation either");
	} finally { await f.close(); }
});

function submitHome() {
	return submitForm(document.querySelector<HTMLButtonElement>('[aria-label="Start session"]')!);
}

test("Home cancels a pending start with Escape and the next send uses the latest topic and mode", async () => {
	const f = await fixture("/", <Home initialConfigured rendering={false} />, lesson, true);
	try {
		await type("typed topic"); await f.dictate(); await submitHome();
		await act(async () => { field().dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" })); });
		await f.settle(Response.json({ text: "discarded" }));
		assert.deepEqual(f.creations, []);
		assert.equal(field().textContent, "typed topic");
		await f.dictate(); await submitHome();
		await type("edited topic");
		await f.click(document.querySelector<HTMLElement>('[data-testid="home-mode-practice"]')!);
		await f.settle(Response.json({ text: "spoken tail" }));
		assert.deepEqual(f.creations, [{ title: "edited topic spoken tail", kind: "practice" }]);
	} finally { await f.close(); }
});

test("leaving Home with a pending start never creates a session from partial text", async () => {
	const f = await fixture("/", <Home initialConfigured rendering={false} />, lesson, true);
	try {
		await type("typed topic"); await f.dictate();
		await submitHome();
		await f.render(null);
		await f.settle(Response.json({ text: "late speech" }));
		assert.deepEqual(f.creations, []);
	} finally { await f.close(); }
});

test("DraftShell appends to edits made during recording and finalization, then uses the latest sender", async () => {
	const sent: string[] = [];
	function Draft({ sender }: { sender: string }) {
		const [text, setText] = useState("initial");
		const mirror = React.useRef(text);
		return <DraftShell busy={false} text={text} onChange={value => { mirror.current = value; setText(value); }}
			onSend={() => { sent.push(`${sender}: ${mirror.current}`); }} />;
	}
	const f = await fixture("/chat/new", <Draft sender="old" />);
	try {
		await f.dictate(); await type("edited while recording");
		await submitForm(document.querySelector<HTMLButtonElement>('[aria-label="Send"]')!);
		await type("edited while recording and waiting");
		await f.render(<Draft sender="current" />);
		assert.deepEqual(sent, []);
		await f.settle(Response.json({ text: "spoken tail" }));
		assert.equal(field().textContent, "edited while recording and waiting spoken tail");
		assert.deepEqual(sent, ["current: edited while recording and waiting spoken tail"]);
	} finally { await f.close(); }
});

test("leaving DraftShell discards both the pending send and late speech", async () => {
	const events: string[] = [];
	const f = await fixture("/chat/new", <DraftShell busy={false} text="typed topic" onChange={text => events.push(text)} onSend={() => events.push("sent")} />);
	try {
		await f.dictate();
		await submitForm(document.querySelector<HTMLButtonElement>('[aria-label="Send"]')!);
		await f.render(null);
		await f.settle(Response.json({ text: "late speech" }));
		assert.deepEqual(events, []);
	} finally { await f.close(); }
});

test("DraftShell aborts pending send on provider failure and allows an explicit new send", async () => {
	const sent: string[] = [];
	function Draft() { const [text, setText] = useState("typed topic"); return <DraftShell busy={false} text={text} onChange={setText} onSend={() => { sent.push(text); }} />; }
	const f = await fixture("/chat/new", <Draft />);
	try {
		await f.dictate(); const send = () => document.querySelector<HTMLButtonElement>('[aria-label="Send"]')!;
		await submitForm(send()); assert.deepEqual(sent, []); await f.settle(); expectFailure();
		assert.equal(field().textContent, "typed topic"); assert.deepEqual(sent, []);
		await submitForm(send()); assert.deepEqual(sent, ["typed topic"]);
	} finally { await f.close(); }
});

test("Chat answer preparation aborts before interceptors and releases reservation on failed speech", async () => {
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={lesson} />);
	try {
		const selector = '[data-testid="answer-field"] [data-file-path-input]';
		await type("typed answer", selector); await f.dictate();
		const submit = () => document.querySelector<HTMLButtonElement>('[type="submit"]')!;
		await submitForm(submit()); await f.settle(); expectFailure();
		assert.equal(field(selector).textContent, "typed answer"); assert.equal(f.posts(), 0); assert.equal(f.preparations(), 0);
		assert.equal(submit().disabled, false);
		await submitForm(submit()); assert.equal(f.preparations(), 1, "retry may reserve a new attempt");
	} finally { await f.close(); }
});

test("native check reveal via click, reading input or bare Enter aborts on failed speech", async () => {
	const messages: LhMessage[] = [
		{ ...lesson[0]!, id: "probe", content: [{ type: "toolCall", id: "done", name: "probe_done", arguments: {} }] } as LhMessage,
		{ id: "done-result", role: "toolResult", toolCallId: "done", toolName: "probe_done", content: [{ type: "text", text: "Done" }], details: { ok: true }, isError: false, timestamp: 2 },
		{ ...lesson[0]!, content: [{ type: "text", text: "Synthetic lesson." }, { type: "toolCall", id: "pending", name: "explain", arguments: { type: "check", nodeId: "node", question: "Explain the result", correctAnswer: "Fixture" } }] } as LhMessage,
	];
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, messages);
	try {
		const selector = '[data-testid="reading-thinking-field"] [data-file-path-input]';
		const reveal = () => document.querySelector<HTMLElement>('[data-testid="teach-check-reveal"]')!;
		const enter = (target: HTMLElement) => act(async () => { target.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" })); });
		assert.ok(reveal()); await type("existing reading", selector);
		for (const action of [() => f.click(reveal()), () => enter(field(selector)), () => enter(document.body)]) {
			await f.dictate(); await action(); await f.settle(); expectFailure();
			assert.ok(reveal(), "check remains unrevealed"); assert.equal(field(selector).textContent, "existing reading");
		}
		await f.click(reveal()); assert.equal(reveal(), null, "explicit retry reveals the check");
	} finally { await f.close(); }
});

test("Plugin standard composer keeps its draft and does not report transcription as a plugin callback failure", async () => {
	const sent: string[] = [], reported: unknown[] = [];
	function Draft() { const [value, setValue] = useState("typed message"); return <PluginStandardComposer composer={{ value, onChange: setValue, onSend: () => { sent.push(value); } }} dictation={{ onTranscript: setValue }} model={{ value: undefined, onChange() {} }} thinking={{ model: undefined, value: "off", onChange() {} }} onError={error => reported.push(error)} />; }
	const f = await fixture("/plugins/fixture/overview", <Draft />);
	try {
		await f.dictate(); const send = () => document.querySelector<HTMLButtonElement>('[aria-label="Send"]')!;
		await submitForm(send()); await f.settle(); expectFailure();
		assert.equal(field('[role="textbox"]').textContent, "typed message"); assert.deepEqual(sent, []); assert.deepEqual(reported, []);
		await submitForm(send()); assert.deepEqual(sent, ["typed message"]);
	} finally { await f.close(); }
});

test("side send, close and navigation leave the companion and draft intact on failed speech", async () => {
	const messages: LhMessage[] = [
		{ ...lesson[0]!, id: "earlier", content: [{ type: "text", text: "Earlier lesson." }], stopReason: "stop" } as LhMessage,
		{ role: "user", id: "learner", timestamp: 2, content: "I follow." },
		...lesson,
	];
	const f = await fixture("/chat/one", <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, messages);
	try {
		const earlier = () => document.querySelector<HTMLElement>('[data-side-segment-id="earlier"]')!;
		const current = () => document.querySelector<HTMLElement>('[data-side-segment-id="question"]')!;
		await f.click(earlier());
		const input = () => document.querySelector<HTMLTextAreaElement>('[data-testid="side-thread-input"]')!;
		assert.ok(input());
		const mic = () => document.querySelector<HTMLElement>('[data-testid="side-dictation-toggle"]')!;
		await f.click(mic()); await f.click(mic()); await f.settle(Response.json({ text: "existing question" }));
		assert.equal(input().value, "existing question");
		const send = () => document.querySelector<HTMLElement>('[aria-label="Send side question"]')!;
		const close = () => document.querySelector<HTMLElement>('[aria-label="Close side conversation"]')!;
		for (const action of [send, close, current]) {
			await f.click(mic());
			await f.click(action()); await f.settle();
			assert.ok(input(), "companion remains open");
			assert.equal(input().value, "existing question");
			assert.match(document.querySelector('[data-testid="side-thread"]')!.textContent!, new RegExp(error));
			assert.equal(f.posts(), 0);
		}
		await f.click(close()); assert.equal(input(), null, "explicit retry closes after failure");
	} finally { await f.close(); }
});
