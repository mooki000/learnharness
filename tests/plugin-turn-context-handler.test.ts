import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProvider, createFauxCore, fauxAssistantMessage, fauxText, type Context, type StreamFunction } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";
import { handingIn } from "../src/server/live/presence.ts";
import type { TurnContextInput } from "../src/server/plugin-turn-context.ts";

// FORK: the per-message plugin background through the real turn handler. The model is the
// SDK's in-process faux. The store and runtime modules below are imported dynamically
// because they read LH_DATA_DIR when first loaded: it must point at the temp folder first.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-turn-context-"));
const originalEnv = process.env, originalFetch = globalThis.fetch;
process.env = { PATH: originalEnv.PATH, HOME: directory, NODE_ENV: "test", NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT, LH_DATA_DIR: directory, LH_AUTH_FILE: path.join(directory, "auth.json") };
fs.writeFileSync(process.env.LH_AUTH_FILE!, "{}");
globalThis.fetch = async () => { throw new Error("CLOSED: unexpected network request"); };
const { piModels } = await import("../src/agent/models.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");

const provider = "turn-context-fixture";
const faux = createFauxCore({});
const entry = { ...faux.getModel(), provider, id: "chat-model" };
const sent: Context[] = [];
const stream: StreamFunction = (model, context, options) => { sent.push(context); return faux.streamSimple(model, context, options); };
piModels().setProvider(createProvider({ id: provider, models: [entry], auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
writeSettings({ version: 1, graph: { enabled: false }, models: { strong: { model: { provider, id: "chat-model" } } } });
after(() => { piModels().deleteProvider(provider); process.env = originalEnv; globalThis.fetch = originalFetch; fs.rmSync(directory, { recursive: true, force: true }); });

const openQuiz = {
	id: "a_quiz", role: "assistant", api: entry.api, provider, model: entry.id, timestamp: 1, stopReason: "toolUse",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	content: [{ type: "toolCall", id: "call-quiz", name: "quiz", arguments: { question: "q", options: [{ label: "a" }], correctAnswer: "a", explanation: "" } }],
} as unknown as LhMessage;

/** One learner message through the handler; returns what was stored and what the model was sent. */
async function turn(text: string, gather: (query: TurnContextInput) => Promise<string | undefined>, before: LhMessage[] = []) {
	const chat = chatStore.createChat("Synthetic turn-context test");
	chatStore.saveSettings(chat.id, { model: { provider, id: "chat-model" } });
	if (before.length) chatStore.saveMessages(chat.id, before);
	faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
	sent.length = 0;
	const response = await handleChatInput(chat.id, { type: "text", text }, options => createTeacherAgent(undefined, { ...options, tools: {} }), undefined, query => gather({ ...query, chatId: chat.id }));
	assert.equal(response.status, 200, await response.clone().text());
	const handle = runningTurn(chat.id);
	if (handle) await new Response(handle.subscribe()).text();
	const stored = chatStore.getChat(chat.id)!.messages.find(message => message.role === "user" && message.content === text)!;
	const wire = sent[0]!.messages.filter(message => message.role === "user").at(-1)!;
	return { chat, stored, wireText: JSON.stringify(wire.content) };
}

test("a normal learner message stores the gathered background and the model receives it with the message", async () => {
	const queries: TurnContextInput[] = [];
	const { stored, wireText } = await turn("Why was that wrong?", async query => { queries.push(query); return "[Background] confuses で and に"; });
	assert.equal(stored.lhContext, "[Background] confuses で and に");
	assert.equal(stored.content, "Why was that wrong?");
	assert.match(wireText, /Why was that wrong\?.*\[Background\] confuses で and に/);
	assert.deepEqual(queries.map(query => [query.agent, query.text]), [["prober", "Why was that wrong?"]]);
	assert.equal("answer" in queries[0]!, false, "a typed message carries no answer");
});

test("a question that opens while the background is being gathered keeps it off the message", async () => {
	const { stored, wireText } = await turn("wait, what does that word mean?", async query => {
		// Another writer poses a question during the await: the handler's first look is stale.
		chatStore.saveMessages(query.chatId, [...chatStore.getChat(query.chatId)!.messages, openQuiz]);
		return "[Background] must not ride an interruption";
	});
	assert.equal(stored.lhContext, undefined);
	assert.doesNotMatch(wireText, /must not ride/);
});

test("with a question already open nothing is gathered at all, and a failing gatherer never blocks the message", async () => {
	let asked = 0;
	const open = await turn("hang on", async () => { asked++; return "never used"; }, [openQuiz]);
	assert.equal(asked, 0);
	assert.equal(open.stored.lhContext, undefined);

	const failed = await turn("Why was that wrong?", async () => { throw new Error("memory is down"); });
	assert.equal(failed.stored.lhContext, undefined);
	assert.equal(failed.stored.content, "Why was that wrong?");
});

/** One quiz answer through the handler, onto an open question; returns the stored result and the model's view. */
async function answered(gather: (query: TurnContextInput) => Promise<string | undefined>, beforeAnswer?: (chatId: string) => void) {
	const chat = chatStore.createChat("Synthetic turn-context answer test");
	chatStore.saveSettings(chat.id, { model: { provider, id: "chat-model" } });
	// A complete quiz call, so that it is a question waiting for its answer.
	const quiz = { ...openQuiz, content: [{ type: "toolCall", id: "call-quiz", name: "quiz", arguments: { question: "Which planet is closest to the sun?", options: [{ label: "Venus" }, { label: "Mercury" }, { label: "Mars" }], correctAnswer: "Mercury", explanation: "Mercury is the innermost planet.", type: "check", nodeId: "planet-order" } }] } as unknown as LhMessage;
	chatStore.saveMessages(chat.id, [quiz]);
	beforeAnswer?.(chat.id);
	faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
	sent.length = 0;
	const answer = { kind: "quiz", questionText: "q", dontKnow: false, answers: [{ label: "a", index: 0 }], correct: true } as never;
	const response = await handleChatInput(chat.id, { type: "answer", toolCallId: "call-quiz", answer }, options => createTeacherAgent(undefined, { ...options, tools: {} }), undefined, gather);
	assert.equal(response.status, 200, await response.clone().text());
	const handle = runningTurn(chat.id);
	if (handle) await new Response(handle.subscribe()).text();
	return { chat, stored: chatStore.getChat(chat.id)!.messages.find(message => message.role === "toolResult")! };
}

const { cancelRequest, requestExercise, startWaiting, watchRequests } = await import("../src/server/live/requests.ts");
const heard = (text: string) => (id: string) => { chatStore.updateLiveTranscript(id, () => [{ role: "user", turn: 1, text, final: true }]); };
const settled = async (id: string) => { const handle = runningTurn(id); if (handle) await new Response(handle.subscribe()).text(); await new Promise(resolve => setTimeout(resolve, 5)); };

test("what the voice asked for waits for the open question and goes with its answer, once", async () => {
	const { chat, stored } = await answered(async ({ chatId }) => {
		assert.equal(await requestExercise(chatId, "First idea.", "next"), "waiting");
		assert.equal(await requestExercise(chatId, "A dictation on へ and に.", "next"), "waiting", "the newest request wins");
		assert.equal(chatStore.getChat(chatId)?.messages.length, 1);
		assert.ok(!("liveRequest" in chatStore.listChats().find(c => c.id === chatId)!), "the session list stays a summary");
		return "Keep the lesson note.";
	}, heard("I mix up those two."));
	assert.match(stored.lhContext!, /Keep the lesson note\.[\s\S]*I mix up those two\.[\s\S]*A dictation on へ and に\./);
	assert.doesNotMatch(stored.lhContext!, /First idea|still on the call/);
	assert.doesNotMatch(JSON.stringify(stored.content), /へ and に/, "the answer itself stays as it was given");
	const record = chatStore.getChat(chat.id)!;
	assert.equal(record.liveRequest, undefined);
	assert.deepEqual(record.liveSeen, { user: 1, assistant: 0 });
	const pair = sent[0]!.messages.slice(-2);
	assert.deepEqual(pair.map(m => m.role), ["assistant", "toolResult"]);
	// The next message does not repeat what the tutor already knows of the call.
	faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
	await handleChatInput(chat.id, { type: "text", text: "And now?" }, options => createTeacherAgent(undefined, { ...options, tools: {} }));
	await settled(chat.id);
	assert.equal(chatStore.getChat(chat.id)!.messages.find(m => m.role === "user")!.lhContext, undefined);
});

test("a request taken back stays out of the lesson, and an old cancel cannot remove a newer one", async () => {
	const { stored } = await answered(async ({ chatId }) => {
		await requestExercise(chatId, "Listening.", "next");
		const first = chatStore.getChat(chatId)!.liveRequest!.id;
		await requestExercise(chatId, "Speaking.", "next");
		assert.equal(cancelRequest(chatId, first), false);
		assert.equal(cancelRequest(chatId, chatStore.getChat(chatId)!.liveRequest!.id), true);
		return "Ordinary lesson";
	});
	assert.equal(stored.lhContext, "Ordinary lesson");
});

test("leaving the open question sets it aside, unanswered, and the exercise starts at once", async () => {
	const chat = chatStore.createChat("Synthetic voice request");
	chatStore.saveSettings(chat.id, { model: { provider, id: "chat-model" } });
	const quiz = { ...openQuiz, content: ["one", "two"].map(id => ({ type: "toolCall", id, name: "quiz", arguments: { question: `Question ${id}?`, options: [{ label: "a" }, { label: "b" }], correctAnswer: "a", explanation: "e", type: "check", nodeId: "n" } })) } as unknown as LhMessage;
	chatStore.saveMessages(chat.id, [quiz]);
	faux.setResponses([fauxAssistantMessage([fauxText("Here it is.")])]);
	// They said "leave this one" about a card they have answered since, or are answering right now: the next one stays.
	assert.equal(await requestExercise(chat.id, "Speaking instead.", "now", "the card before"), "waiting");
	await handingIn(chat.id, async () => { assert.equal(await requestExercise(chat.id, "Speaking instead.", "now", "one"), "waiting"); });
	assert.equal(chatStore.getChat(chat.id)!.messages.length, 1);
	assert.equal(await requestExercise(chat.id, "Speaking instead.", "now", "one"), "started");
	await settled(chat.id);
	const messages = chatStore.getChat(chat.id)!.messages;
	assert.deepEqual(messages.slice(0, 4).map(m => m.role), ["assistant", "toolResult", "toolResult", "user"], "every card of the set is set aside");
	assert.ok(messages.slice(1, 3).every(m => (m as { details?: { dismissed?: boolean } }).details?.dismissed === true));
	assert.equal(messages[3]!.role === "user" && messages[3]!.content, "From our call: Speaking instead.");
	assert.equal(await startWaiting(chat.id), "started", "nothing is left to start twice");
	assert.equal(chatStore.getChat(chat.id)!.messages.filter(m => m.role === "user").length, 1);
});

test("a request that cannot start is tried again when the lesson has moved on, not over and over", async (t) => {
	watchRequests();
	const chat = chatStore.createChat("Synthetic full disk");
	chatStore.saveSettings(chat.id, { model: { provider, id: "chat-model" } });
	t.mock.method(console, "error", () => {}); t.mock.method(console, "warn", () => {});
	const save = t.mock.method(chatStore, "saveMessages", () => { throw new Error("disk full"); });
	await assert.rejects(requestExercise(chat.id, "A dictation.", "now"), /could not/);
	for (let i = 0; i < 20; i++) await settled(chat.id);
	assert.equal(save.mock.callCount(), 1, "its own failed start does not start it again");
	save.mock.restore();
	faux.setResponses([fauxAssistantMessage([fauxText("Hello.")]), fauxAssistantMessage([fauxText("Here it is.")])]);
	await handleChatInput(chat.id, { type: "text", text: "Hello" });
	for (let i = 0; i < 100 && chatStore.getChat(chat.id)!.liveRequest; i++) await settled(chat.id);
	assert.equal(chatStore.getChat(chat.id)!.liveRequest, undefined);
});

test("a long talk is kept whole, and only what is said from now on is news for the tutor", () => {
	const chat = chatStore.createChat("Synthetic long talk");
	const turns = (count: number) => Array.from({ length: count }, (_, i) => ({ role: "user" as const, turn: i + 1, text: `Sentence ${i + 1}`, final: true }));
	chatStore.updateLiveTranscript(chat.id, () => turns(300));
	const record = chatStore.getChat(chat.id)!;
	assert.equal(record.liveTranscript!.length, 300);
	assert.deepEqual(record.liveSeen, { user: 0, assistant: 0 });
});

test("a request made while the tutor is working starts by itself when that turn ends", async () => {
	watchRequests();
	const chat = chatStore.createChat("Synthetic waiting request");
	chatStore.saveSettings(chat.id, { model: { provider, id: "chat-model" } });
	faux.setResponses([fauxAssistantMessage([fauxText("first")]), fauxAssistantMessage([fauxText("second")])]);
	await handleChatInput(chat.id, { type: "text", text: "Hello" });
	assert.equal(await requestExercise(chat.id, "A short dictation.", "now"), "waiting");
	for (let i = 0; i < 100 && chatStore.getChat(chat.id)!.messages.filter(m => m.role === "assistant").length < 2; i++) await settled(chat.id);
	assert.deepEqual(chatStore.getChat(chat.id)!.messages.map(m => m.role === "user" ? m.content : m.role), ["Hello", "assistant", "From our call: A short dictation.", "assistant"]);
	assert.equal(chatStore.getChat(chat.id)!.liveRequest, undefined);
});

test("an answer stores the gathered background on its result and the model receives it inside that result", async () => {
	const queries: TurnContextInput[] = [];
	const { stored } = await answered(async query => { queries.push(query); return "[Background] a new sitting begins"; });

	assert.deepEqual(queries.map(query => [query.kind, query.text, query.agent]), [["answer", "", "prober"]]);
	// The plugin is told what was answered, so its background can be about that answer.
	assert.deepEqual(queries[0]!.answer, { kind: "quiz", questionText: "q", dontKnow: false, answers: [{ label: "a", index: 0 }], correct: true });
	assert.equal(stored.lhContext, "[Background] a new sitting begins");
	assert.doesNotMatch(JSON.stringify(stored.content), /a new sitting begins/, "the record keeps the answer as it was given");
	const wire = sent[0]!.messages.find(message => message.role === "toolResult")!;
	assert.match(JSON.stringify(wire.content), /a new sitting begins/);
	// The answer still follows its question directly: the background is not a message of its own.
	assert.deepEqual(sent[0]!.messages.map(message => message.role as string).filter(role => role !== "system"), ["assistant", "toolResult"]);
});
