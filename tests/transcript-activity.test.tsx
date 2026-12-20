import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { Chat } from "../components/chat.tsx";
import { AssistantParts } from "../components/assistant-parts.tsx";
import { ToolPartRenderer } from "../components/plugin-renderers.tsx";
import { applyExpandByDefault, toggleAllDisclosures } from "../components/disclosure-store.ts";
import { projectView, type LhMessage, type LhViewPart, type LiveTurnState } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

(globalThis as Record<string, unknown>).React = React;

function assistant(id: string, ...content: AssistantMessage["content"]): LhMessage {
	return { id, role: "assistant", content, api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1,
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
function call(id: string, name: string, input: ToolCall["arguments"] = { query: id }): ToolCall {
	return { type: "toolCall", id, name, arguments: input };
}
function result(tool: ToolCall, details?: ToolResultMessage["details"], error?: string): LhMessage {
	return { id: `result-${tool.id}`, role: "toolResult", toolCallId: tool.id, toolName: tool.name, timestamp: 2,
		content: [{ type: "text", text: error ?? `Found ${tool.id}` }], details, isError: error !== undefined };
}
const toggles = '[data-testid="transcript-activity-toggle"]';
const cards = '[data-testid="tool-call-card"]';
const spinner = '[data-testid="braille-spinner"]';

test("a restored picture lesson has one activity before the book; renderers, prose, answers and side entries stay inline", async () => {
	const probe = call("assessment", "probe_done");
	const lookups = [call("coverage", "jp_coverage"), ...Array.from({ length: 5 }, (_, i) => call(`picture-${i}`, "jp_stock"))];
	const next = call("another", "jp_stock"), last = call("last", "jp_stock");
	const book = call("book", "jp_passage"), mark = call("mark", "jp_mark");
	const say = call("say", "send_to_user", { message: "Here is the explanation." });
	const question = call("question", "explain", { type: "check", nodeId: "n", question: "What happened?", correctAnswer: "They left." });
	const messages: LhMessage[] = [
		assistant("probe", probe), result(probe, { ok: true }),
		{ id: "handoff", role: "custom", customType: "probe-handoff", content: "", display: false, details: {}, timestamp: 2 },
		assistant("opening", ...lookups), ...lookups.map(tool => result(tool)),
		assistant("second", { type: "thinking", thinking: "Choose the next scene." }, { type: "text", text: " \n" }, next), result(next, { matches: 14 }),
		assistant("third", last), result(last),
		assistant("show", { type: "thinking", thinking: "Arrange the pages." }, book), result(book),
		assistant("feedback", mark), result(mark), assistant("explanation", say), result(say),
		assistant("ask", question), result(question, { kind: "explain", questionText: "What happened?", answers: [], text: "They left.", committed: "They left." }),
		assistant("response", { type: "text", text: "Good answer." }),
	];
	const before = structuredClone(messages);
	const fixture = await mountPluginChrome({ activate(ctx) {
		for (const [toolName, label] of [["jp_passage", "Picture book"], ["jp_mark", "Teacher feedback"]] as const) {
			ctx.registerToolRenderer({ toolName, mount(container) { container.textContent = label; } });
		}
	} }, <Chat chatId="one" title="Lesson" initialMessages={messages} />, {
		pathname: "/chat/one",
		prepareDom(dom) {
			const restore: (() => void)[] = [];
			function install(target: object, key: string, value: unknown) {
				const previous = Object.getOwnPropertyDescriptor(target, key);
				Object.defineProperty(target, key, { configurable: true, value });
				restore.push(() => previous ? Object.defineProperty(target, key, previous) : Reflect.deleteProperty(target, key));
			}
			install(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
			install(dom.window, "location", new URL("http://fixture/chat/one"));
			install(dom.window, "localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
			install(dom.window.HTMLElement.prototype, "getAnimations", () => []);
			install(dom.window.HTMLElement.prototype, "offsetWidth", dom.window.innerWidth);
			return () => restore.forEach(fn => fn());
		},
		fetch: async (url) => {
			if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
			if (url === "/api/settings") return Response.json({});
			if (url === "/api/chats/one") return Response.json({ id: "one", messages });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			assert.fail(`Unexpected fixture request: ${url}`);
		},
	});
	try {
		const root = fixture.document.querySelector("[data-session-find-root]")!;
		assert.equal(root.querySelectorAll(toggles).length, 1);
		const toggle = root.querySelector<HTMLButtonElement>(toggles)!;
		assert.match(toggle.textContent!, /8 tool calls/);
		assert.equal(toggle.getAttribute("aria-expanded"), "false");
		assert.equal(root.querySelector(`${cards}, ${spinner}`), null);
		assert.doesNotMatch(root.textContent!, /AGENT’S THINKING|jp_stock|Choose the next scene/);
		assert.deepEqual([...root.querySelectorAll('[data-plugin-renderer]')].map(node => node.textContent), ["Picture book", "Teacher feedback"]);
		assert.match(root.querySelector('#message-explanation[data-source-message-id="explanation"]')!.textContent!, /Here is the explanation/);
		assert.deepEqual([...root.querySelectorAll('[data-testid="phase-divider-teach"], [data-testid="answered-card"], [data-side-segment-id], #message-response')]
			.map(el => el.getAttribute("data-side-segment-id") ?? el.getAttribute("data-testid") ?? el.id), ["phase-divider-teach", "answered-card", "probe", "message-response", "response"]);
		await fixture.click(toggle);
		assert.deepEqual([...root.querySelectorAll(cards)].map(node => node.getAttribute("data-tool")), [...lookups, next, last].map(tool => tool.name));
		assert.match(root.textContent!, /picture-3.*Found picture-3/s);
		assert.match(root.textContent!, /"matches": 14/);
		let reachedDock = false;
		const recordKey = () => { reachedDock = true; };
		fixture.document.addEventListener("keydown", recordKey);
		try {
			for (const key of ["Enter", " "]) {
				const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key });
				toggle.dispatchEvent(event);
				assert.equal(event.defaultPrevented, false, "native keyboard activation stays enabled");
				assert.equal(reachedDock, false, "activating activity must not submit a question");
			}
		} finally { fixture.document.removeEventListener("keydown", recordKey); }
		const thought = [...root.querySelectorAll("button")].find(node => node.textContent === "AGENT’S THINKING")!;
		await fixture.click(thought);
		assert.match(root.textContent!, /Choose the next scene/);
		await fixture.click(toggle);
		assert.equal(root.querySelector(cards), null);
		assert.deepEqual(messages, before);
	} finally { await fixture.close(); }
});

test("phase and side seams between traces keep their indices; dispatch and protected questions never enter activity", async () => {
	const trace = (id: string): LhViewPart => ({ type: "tool-lookup", toolCallId: id, state: "output-available", output: id });
	const parts: LhViewPart[] = [
		trace("a"), { type: "step-start" }, trace("b"), { type: "step-start" }, trace("c"),
		{ type: "tool-worker", toolCallId: "d", state: "output-available",
			result: { content: [], isError: false, details: { jobId: "job", dispatched: true } } },
		{ type: "tool-assessment", pluginQuestion: { status: "unreadable" }, state: "output-error", input: "private question" },
	];
	const fixture = await mountPluginChrome({ activate() {} }, <AssistantParts parts={parts} streaming
		teachStep={1} sideEntries={new Map([[3, "before"]])}
		renderPart={(part, i) => part.type === "step-start" ? <hr key={i} data-step={i} /> : <ToolPartRenderer key={i} part={part} />} />);
	try {
		const doc = fixture.document;
		assert.deepEqual([...doc.querySelectorAll(`${toggles}, [data-step], [data-testid="dispatch-card"]`)]
			.map(el => el.getAttribute("data-step") ?? el.getAttribute("data-testid")),
			["transcript-activity-toggle", "1", "transcript-activity-toggle", "3", "transcript-activity-toggle", "dispatch-card"]);
		assert.equal(doc.querySelector(`${toggles} ${spinner}`), null, "work before visible content is no longer the live tail");
		assert.match(doc.body.textContent!, /Question unavailable/);
		for (const button of doc.querySelectorAll<HTMLButtonElement>(toggles)) await fixture.click(button);
		assert.doesNotMatch(doc.body.textContent!, /private question/);
	} finally { await fixture.close(); }
});

function activity(messages: LhMessage[], live?: LiveTurnState) {
	const parts = projectView(messages, live)[0]!.parts;
	return <AssistantParts parts={parts} streaming={!!live} sideEntries={undefined} teachStep={null}
		renderPart={(part, i) => part.type === "step-start" ? null : <ToolPartRenderer key={i} part={part} />} />;
}

test("one disclosure survives live steps, reports failures, and never leaves an aborted or dangling call running", async () => {
	const first = call("one", "read", { path: "notes.txt" }), next = call("two", "other_lookup");
	const initial = assistant("start", first);
	const live: LiveTurnState = { inFlight: true, executions: new Map(), streamingIds: new Set(["start", "next"]) };
	const fixture = await mountPluginChrome({ activate() {} }, activity([initial], live));
	try {
		const doc = fixture.document;
		const toggle = doc.querySelector<HTMLButtonElement>(toggles)!;
		assert.ok(toggle.querySelector(spinner));
		assert.match(toggle.textContent!, /Reading a file….*1 tool call/);
		await fixture.click(toggle);
		const messages = [initial, result(first, "File contents"), assistant("next", { type: "thinking", thinking: "Read it again." }, next)];
		await fixture.render(activity(messages, live));
		assert.equal(toggle, doc.querySelector(toggles));
		assert.equal(toggle.getAttribute("aria-expanded"), "true");
		assert.match(toggle.textContent!, /2 tool calls/);
		assert.match(doc.body.textContent!, /File contents/);
		const failed = [...messages, result(next, undefined, "Lookup failed")];
		await fixture.render(activity(failed, live));
		assert.match(toggle.textContent!, /Retrying….*1 failed/);
		assert.match(doc.body.textContent!, /Lookup failed/);
		await fixture.render(activity(failed));
		assert.match(toggle.textContent!, /1 failed/);
		assert.doesNotMatch(doc.body.textContent!, /Retrying…|running…/);
		await fixture.render(activity([...messages, result(next, undefined, "Operation aborted")]));
		assert.match(toggle.textContent!, /1 stopped/);
		assert.doesNotMatch(doc.body.textContent!, /Retrying…|1 failed/);
		await fixture.render(activity(messages));
		assert.match(doc.body.textContent!, /No result/);
		assert.equal(doc.querySelector(spinner), null);
		await fixture.click(toggle);
		await act(async () => toggleAllDisclosures("agentThinking", false));
		assert.match(doc.body.textContent!, /Read it again/);
	} finally { await fixture.close(); applyExpandByDefault("agentThinking", false); }
});
