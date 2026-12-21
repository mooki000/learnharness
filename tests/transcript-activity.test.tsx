import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { Chat } from "../components/chat.tsx";
import { visitAssistantParts } from "../components/assistant-parts.tsx";
import { JobsContext } from "../components/jobs-context.ts";
import { usePlugins } from "../components/plugins.tsx";
import { ToolPartRenderer } from "../components/plugin-renderers.tsx";
import { applyExpandByDefault, toggleAllDisclosures } from "../components/disclosure-store.ts";
import { AppearanceProvider, useAppearance } from "../components/settings/appearance.tsx";
import { buildSubagentSteer, DEFAULT_THEME, kbdEventForAction, projectView, type AppearanceSettings, type LhMessage, type LhViewPart, type LiveTurnState } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

(globalThis as Record<string, unknown>).React = React;

function assistant(id: string, ...content: AssistantMessage["content"]): Extract<LhMessage, { role: "assistant" }> {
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

const hiddenChrome = `${toggles}, ${cards}, [data-testid="live-tool-card"], [data-testid="tool-retry"]`;

function installOverlayObserver() {
	const previous = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class { observe() {} unobserve() {} disconnect() {} } });
	return () => { if (previous) Object.defineProperty(globalThis, "ResizeObserver", previous); else Reflect.deleteProperty(globalThis, "ResizeObserver"); };
}

function AssistantParts(props: Omit<Parameters<typeof visitAssistantParts>[0], "renderers" | "jobs" | "renderWork" | "renderPart" | "detailed"> & {
	renderPart: (part: LhViewPart, index: number) => React.ReactNode;
}) {
	const rows: React.ReactNode[] = [];
	const { snapshot } = usePlugins();
	visitAssistantParts({
		...props, detailed: false, renderers: snapshot.toolRenderers, jobs: React.useContext(JobsContext),
		renderPart: (part, index) => rows.push(props.renderPart(part, index)),
		renderWork: (node, i) => rows.push(<React.Fragment key={i}>{node}</React.Fragment>),
	});
	return rows;
}

async function mountLesson(messages: LhMessage[]) {
	let onAppearanceChange!: (settings: AppearanceSettings | undefined) => void;
	function CaptureAppearance() {
		onAppearanceChange = useAppearance().onAppearanceChange;
		return null;
	}
	const fixture = await mountPluginChrome({ activate(ctx) {
		for (const [toolName, label] of [["jp_passage", "Picture book"], ["jp_mark", "Teacher feedback"]] as const) {
			ctx.registerToolRenderer({ toolName, mount(container) { container.textContent = label; } });
		}
	} }, <AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
		<CaptureAppearance />
		<Chat chatId="one" title="Lesson" initialMessages={messages} />
	</AppearanceProvider>, {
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
			if (url === "/api/themes") return Response.json({ themes: [] });
			if (url === "/api/settings") return Response.json({});
			if (url === "/api/chats/one") return Response.json({ id: "one", messages });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			assert.fail(`Unexpected fixture request: ${url}`);
		},
	});
	return { ...fixture, root: fixture.document.querySelector("[data-session-find-root]")!,
		setAppearance: (value: AppearanceSettings) => act(async () => onAppearanceChange(value)) };
}

for (const enabled of [false, true]) test(`${enabled ? "Opt-in" : "Quiet"} picture lesson keeps cards, prose, learner thinking and side entries inline`, async () => {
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
		assistant("feedback", mark), result(mark),
		assistant("alone", { type: "thinking", thinking: "Review the story." }),
		assistant("explanation", say), result(say),
		assistant("ask", question), result(question, { kind: "explain", questionText: "What happened?", answers: [], text: "They left.", committed: "They left.", thinking: "I saw the clue." }),
		assistant("response", { type: "text", text: "Good answer." }),
	];
	const before = structuredClone(messages);
	const fixture = await mountLesson(messages);
	try {
		const { root } = fixture;
		await act(async () => { window.dispatchEvent(new window.Event(kbdEventForAction("toggle-agent-thinking"), { cancelable: true })); });
		if (enabled) await fixture.setAppearance({ showAgentActivity: true });
		else await fixture.setAppearance({ expandByDefault: { agentThinking: true } });
		assert.deepEqual([...root.querySelectorAll('[data-plugin-renderer]')].map(node => node.textContent), ["Picture book", "Teacher feedback"]);
		assert.match(root.querySelector('#message-explanation[data-source-message-id="explanation"]')!.textContent!, /Here is the explanation/);
		assert.match(root.querySelector('[data-testid="your-thinking"]')!.textContent!, /I saw the clue/);
		assert.deepEqual([...root.querySelectorAll('[data-testid="phase-divider-teach"], [data-testid="answered-card"], [data-side-segment-id], #message-response')]
			.map(el => el.getAttribute("data-side-segment-id") ?? el.getAttribute("data-testid") ?? el.id), ["probe", "phase-divider-teach", "answered-card", "message-response", "response"]);
		assert.deepEqual(messages, before);
		if (!enabled) {
			assert.equal(root.querySelector(`${hiddenChrome}, ${spinner}`), null);
			assert.equal(root.querySelectorAll(".lh-source-passage").length, 2);
			assert.doesNotMatch(root.textContent!, /AGENT’S THINKING|jp_stock|jp_coverage|Choose the next scene|Review the story/);
			return;
		}
		assert.equal(root.querySelectorAll(toggles).length, 1);
		const toggle = root.querySelector<HTMLButtonElement>(toggles)!;
		assert.match(toggle.textContent!, /8 tool calls/);
		assert.equal(toggle.getAttribute("aria-expanded"), "false");
		assert.equal(root.querySelector(`${cards}, ${spinner}`), null);
		assert.doesNotMatch(root.textContent!, /jp_stock|Choose the next scene/);
		assert.match(root.textContent!, /AGENT’S THINKING/);
		assert.equal(root.querySelector('[data-testid="transcript-prose-rule"]'), null, "the named teaching cut owns the prose seam");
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
		const passage = root.querySelector('[data-plugin-renderer]');
		await fixture.setAppearance({ showAgentActivity: false });
		assert.equal(root.querySelector(hiddenChrome), null);
		assert.doesNotMatch(root.textContent!, /AGENT’S THINKING|Choose the next scene|Review the story/);
		assert.equal(root.querySelector('[data-plugin-renderer]'), passage);
		await fixture.setAppearance({ showAgentActivity: true });
		await fixture.click(root.querySelector<HTMLButtonElement>(toggles)!);
		assert.match(root.textContent!, /Found picture-3/);
		assert.deepEqual(messages, before);
	} finally { await fixture.close(); applyExpandByDefault("agentThinking", false); }
});

test("quiet trace-only groups and standalone thoughts leave no wrappers around learner, worker and recovery rows", async () => {
	const lookup = call("coverage", "jp_coverage"), plan = call("plan", "plan_init");
	const fixture = await mountLesson([
		assistant("intro", { type: "thinking", thinking: "Inspect the lesson." }),
		assistant("coverage", lookup), result(lookup), assistant("planned", plan), result(plan, { ok: true }),
		{ id: "learner", role: "user", content: "Please continue.", timestamp: 3 },
		assistant("first", { type: "thinking", thinking: "First thought." }),
		assistant("second", { type: "thinking", thinking: "Second thought." }, { type: "text", text: " \n" }),
		buildSubagentSteer({ id: "lesson-job", kind: "plugin", toolCallId: "worker" }, {
			pluginId: "lesson", toolName: "worker", input: {}, text: "Saved worker lesson.",
			outcome: { id: "task", status: "succeeded", result: {} },
		}),
		assistant("bad-question", call("bad", "quiz", { question: "Incomplete" })),
	]);
	try {
		const { root } = fixture;
		assert.equal(root.querySelector(`${hiddenChrome}, .lh-source-passage, ${spinner}`), null);
		assert.doesNotMatch(root.textContent!, /AGENT’S THINKING|thought\.|Found coverage/);
		assert.match(root.querySelector('[data-testid="user-message"]')!.textContent!, /Please continue/);
		assert.match(root.querySelector('[data-testid="plugin-worker-card"]')!.textContent!, /Saved worker lesson/);
		assert.equal(root.querySelectorAll(".is-assistant").length, 1);
		assert.ok(root.querySelector('.is-assistant [data-testid="retry-malformed-question"]'));
	} finally { await fixture.close(); }
});

test("an otherwise hidden failed turn keeps its error and retry action", async () => {
	const failure = assistant("failed", { type: "thinking", thinking: "Private reasoning" });
	const fixture = await mountLesson([
		{ id: "learner", role: "user", content: "Go on.", timestamp: 1 },
		{ ...failure, stopReason: "error", errorMessage: "Provider unavailable" },
	]);
	try {
		const { root } = fixture;
		assert.match(root.textContent!, /Provider unavailable/);
		assert.ok(root.querySelector('[data-testid="retry-failed-turn"]'));
		assert.equal(root.querySelector(`${hiddenChrome}, ${spinner}, .is-assistant`), null);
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
	const view = (showAgentActivity: boolean) => <AssistantParts parts={parts} streaming showAgentActivity={showAgentActivity}
		teachStep={1} sideEntries={new Map([[3, "before"]])}
		renderPart={(part, i) => part.type === "step-start" ? <hr key={i} data-step={i} /> : <ToolPartRenderer key={i} part={part} showAgentActivity={showAgentActivity} />} />;
	const fixture = await mountPluginChrome({ activate() {} }, view(true), { prepareDom: installOverlayObserver });
	try {
		const doc = fixture.document;
		assert.deepEqual([...doc.querySelectorAll(`${toggles}, [data-step], [data-testid="dispatch-unavailable"]`)]
			.map(el => el.getAttribute("data-step") ?? el.getAttribute("data-testid")),
			["transcript-activity-toggle", "1", "transcript-activity-toggle", "3", "transcript-activity-toggle", "dispatch-unavailable"]);
		assert.equal(doc.querySelector(`${toggles} ${spinner}`), null, "work before visible content is no longer the live tail");
		assert.match(doc.body.textContent!, /Question unavailable/);
		for (const button of doc.querySelectorAll<HTMLButtonElement>(toggles)) await fixture.click(button);
		assert.doesNotMatch(doc.body.textContent!, /private question/);
		await fixture.render(view(false));
		assert.equal(doc.querySelector(toggles), null);
		assert.deepEqual([...doc.querySelectorAll("[data-step]")].map(el => el.getAttribute("data-step")), ["1", "3"]);
		assert.match(doc.querySelector('[data-testid="dispatch-unavailable"]')!.textContent!, /Status unavailable/);
		assert.match(doc.body.textContent!, /Question unavailable/);
		assert.doesNotMatch(doc.body.textContent!, /private question/);
	} finally { await fixture.close(); }
});

function activity(messages: LhMessage[], live?: LiveTurnState, showAgentActivity = true) {
	const parts = projectView(messages, live)[0]!.parts;
	return <AssistantParts parts={parts} streaming={!!live} showAgentActivity={showAgentActivity} sideEntries={undefined} teachStep={null}
		renderPart={(part, i) => part.type === "step-start" ? null : part.type === "text" ? <p key={i}>{part.text}</p>
			: <ToolPartRenderer key={i} part={part} showAgentActivity={showAgentActivity} />} />;
}

test("quiet mode keeps a failed plugin's alert without exposing raw tool inputs or results", async () => {
	const tool = call("book", "jp_passage", { query: "Hidden input" });
	const fixture = await mountPluginChrome({ activate(ctx) {
		ctx.registerToolRenderer({ toolName: tool.name, mount() { throw new Error("Cannot display passage"); } });
	} }, activity([assistant("story", tool), result(tool)], undefined, false));
	try {
		assert.match(fixture.document.querySelector('[role="alert"]')!.textContent!, /Cannot display passage/);
		assert.equal(fixture.document.querySelector(cards), null);
		assert.doesNotMatch(fixture.document.body.textContent!, /Hidden input|Found book/);
	} finally { await fixture.close(); }
});

test("quiet live steps share one neutral cue until the lesson arrives or work stops", async () => {
	const live: LiveTurnState = { inFlight: true, executions: new Map(), streamingIds: new Set(["start", "tools", "next", "lesson"]) };
	const first = call("one", "read", { path: "secret.txt" }), second = call("two", "jp_coverage"), next = call("three", "visual");
	const thought = assistant("start", { type: "thinking", thinking: "Private thought." });
	const tools = [thought, assistant("tools", first, second)];
	const completed = [...tools, result(first), result(second)];
	const fixture = await mountPluginChrome({ activate() {} }, activity([assistant("start")], live, false));
	try {
		const { body } = fixture.document;
		assert.equal(body.textContent, "Working…", "first empty assistant event takes over from the pending indicator");
		for (const messages of [[thought], tools, completed, [...completed, assistant("next", next)]]) {
			await fixture.render(activity(messages, live, false));
			assert.equal(body.querySelectorAll(spinner).length, 1);
			assert.equal(body.textContent, "Working…");
			assert.equal(body.querySelector(`${hiddenChrome}, .is-assistant`), null);
		}
		await fixture.render(activity([...completed, assistant("lesson", { type: "text", text: "The lesson." })], live, false));
		assert.equal(body.textContent, "The lesson.");
		assert.equal(body.querySelector(spinner), null);
		for (const messages of [tools, completed, [...tools, result(second, undefined, "Failed")]]) {
			await fixture.render(activity(messages, undefined, false));
			assert.equal(body.querySelector(`${hiddenChrome}, ${spinner}, .is-assistant`), null);
			assert.equal(body.textContent, "");
		}
		await fixture.render(activity([...tools, result(second, undefined, "Operation aborted")], live, false));
		assert.equal(body.querySelector(spinner), null);
	} finally { await fixture.close(); }
});

test("one disclosure survives live steps, reports failures, and never leaves an aborted or dangling call running", async () => {
	const first = call("one", "read", { path: "notes.txt" }), next = call("two", "other_lookup");
	const initial = assistant("start", first);
	const live: LiveTurnState = { inFlight: true, executions: new Map(), streamingIds: new Set(["start", "next"]) };
	const fixture = await mountPluginChrome({ activate() {} }, activity([initial], live), { prepareDom: installOverlayObserver });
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
