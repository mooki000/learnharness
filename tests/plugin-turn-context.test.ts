import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { newUserMessage, toLlmMessages, withAnswerContext, withTurnContext, type LhMessage } from "../src/core/native-messages.ts";
import { gatherTurnContext, TURN_CONTEXT_OPERATION } from "../src/server/plugin-turn-context.ts";

type Handler = (input: unknown) => unknown;
function host(plugins: Record<string, { name?: string; enabled?: boolean; status?: "active" | "error" | "disabled"; handler?: Handler }>) {
	const calls: { id: string; operation: string; input: unknown }[] = [];
	return {
		calls,
		list: () => Object.entries(plugins).map(([id, plugin]) => ({
			id, enabled: plugin.enabled ?? true, status: plugin.status ?? "active" as const,
			manifest: plugin.name ? { apiVersion: 1 as const, id, name: plugin.name, version: "1.0.0", minAppVersion: "0.3.0" } : undefined,
		})),
		async call(id: string, operation: string, input?: unknown) {
			calls.push({ id, operation, input });
			const handler = plugins[id]!.handler;
			if (!handler) throw new Error(`Unknown plugin operation: ${operation}`);
			return handler(input);
		},
	};
}
const input = { chatId: "chat_1", agent: "teacher" as const, kind: "message" as const, text: "Why was that wrong?" };

test("background from every active plugin is labelled with its source; silent, missing and failing plugins add nothing", async () => {
	const plugins = host({
		japanese: { name: "Japanese", handler: () => "  The learner confuses で and に.  " },
		notes: { handler: async () => "Prefers short answers." },
		silent: { handler: () => null },
		plain: {},
		broken: { handler: () => { throw new Error("boom"); } },
		off: { enabled: false, handler: () => "never asked" },
		failed: { status: "error", handler: () => "never asked" },
	});
	assert.equal(await gatherTurnContext(plugins, input), [
		"[Background from the Japanese plugin, for you only: the learner did not write it and cannot see it.]\nThe learner confuses で and に.",
		"[Background from the notes plugin, for you only: the learner did not write it and cannot see it.]\nPrefers short answers.",
	].join("\n\n"));
	assert.deepEqual(plugins.calls.map(call => call.id), ["japanese", "notes", "silent", "plain", "broken"]);
	assert.deepEqual(plugins.calls[0], { id: "japanese", operation: TURN_CONTEXT_OPERATION, input });
});

test("a slow plugin is not waited for, an empty message asks nobody, and long background is cut", async () => {
	const stalled = Promise.withResolvers<string>();
	const plugins = host({ slow: { handler: () => stalled.promise }, quick: { name: "Quick", handler: () => "x".repeat(5000) } });
	const started = Date.now();
	const text = await gatherTurnContext(plugins, input, 30);
	stalled.resolve("too late");
	assert.ok(Date.now() - started < 1000);
	assert.equal(text!.length, "[Background from the Quick plugin, for you only: the learner did not write it and cannot see it.]\n".length + 4000);
	assert.doesNotMatch(text!, /too late/);

	const none = host({ quick: { handler: () => "never asked" } });
	assert.equal(await gatherTurnContext(none, { ...input, text: "  " }), undefined);
	assert.equal(none.calls.length, 0);
	assert.equal(await gatherTurnContext(host({}), input), undefined);
});

test("a spoken turn reaches the plugin operation with live: true, and a typed turn without the key", async () => {
	const plugins = host({ japanese: { handler: () => "note" } });
	await gatherTurnContext(plugins, { ...input, live: true });
	await gatherTurnContext(plugins, input);
	assert.deepEqual(plugins.calls.map(call => call.input), [{ ...input, live: true }, input]);
	assert.equal("live" in (plugins.calls[1]!.input as object), false);
});

test("stored background reaches the model as one more block of its message and nothing else changes", () => {
	const first = newUserMessage("Why was that wrong?");
	const plain = newUserMessage("thanks");
	const [stored] = withTurnContext([first], "[Background]\nThe learner confuses で and に.", []);
	assert.equal(stored!.content, first.content, "the learner's own words are untouched in the record");
	assert.equal(stored!.lhContext, "[Background]\nThe learner confuses で and に.");
	assert.equal(withTurnContext([first], undefined, [])[0], first);

	const wire = toLlmMessages([stored, plain] as unknown as AgentMessage[]);
	assert.deepEqual(wire.map(message => message.role), ["user", "user"]);
	assert.deepEqual(wire[0]!.content, [{ type: "text", text: "Why was that wrong?" }, { type: "text", text: "[Background]\nThe learner confuses で and に." }]);
	assert.equal("lhContext" in wire[0]!, false);
	assert.deepEqual(wire[1], toLlmMessages([plain] as unknown as AgentMessage[])[0]);
});

test("background goes on the learner's message, not on the pieces around it", () => {
	const marker: LhMessage = { id: "m1", role: "custom", customType: "problem-dismissed", content: "", display: true, details: null, timestamp: 1 };
	const message = newUserMessage("next topic please");
	const out = withTurnContext([marker, message], "note", []);
	assert.equal(out[0], marker);
	assert.equal(out[1]!.lhContext, "note");
	assert.deepEqual(withTurnContext([marker], "note", []), [marker]);
});

test("a message sent into an open question carries no background, whatever was gathered for it", () => {
	const quiz = {
		id: "a1", role: "assistant", api: "faux", provider: "faux", model: "faux", timestamp: 1, stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [{ type: "toolCall", id: "call-1", name: "quiz", arguments: { question: "q", options: [{ label: "a" }], correctAnswer: "a", explanation: "" } }],
	} as unknown as LhMessage;
	const message = newUserMessage("wait, what does that word mean?");
	assert.equal(withTurnContext([message], "note", [quiz])[0], message);
	const answered = { id: "r1", role: "toolResult", toolCallId: "call-1", toolName: "quiz", isError: false, timestamp: 2, content: [{ type: "text", text: "answered" }], details: { answers: [{ label: "a", index: 0 }] } } as unknown as LhMessage;
	assert.equal(withTurnContext([message], "note", [quiz, answered])[0]!.lhContext, "note");
});

test("an answer asks the plugins although it has no text, and its background rides the result of the answer that wakes the turn", async () => {
	const plugins = host({ japanese: { name: "Japanese", handler: () => "A new sitting begins." } });
	const answered = { chatId: "chat_1", agent: "teacher" as const, kind: "answer" as const, text: "" };
	assert.match((await gatherTurnContext(plugins, answered))!, /A new sitting begins\.$/);
	assert.deepEqual(plugins.calls[0]!.input, answered);

	const call = (id: string) => ({ type: "toolCall", id, name: "quiz", arguments: { question: "q", options: [{ label: "a" }], correctAnswer: "a", explanation: "" } });
	const asks = (...ids: string[]) => ({
		id: `a_${ids.join("_")}`, role: "assistant", api: "faux", provider: "faux", model: "faux", timestamp: 1, stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: ids.map(call),
	}) as unknown as LhMessage;
	const result = (id: string) => ({ id: `r_${id}`, role: "toolResult", toolCallId: id, toolName: "quiz", isError: false, timestamp: 2, content: [{ type: "text", text: "answered" }], details: { answers: [{ label: "a", index: 0 }] } }) as unknown as LhMessage;

	const [stored] = withAnswerContext([result("call-1")], "note", [asks("call-1")]);
	assert.equal(stored!.lhContext, "note");
	assert.equal(withAnswerContext([result("call-1")], undefined, [asks("call-1")])[0]!.lhContext, undefined);
	// Two questions asked together: the first answer wakes no turn and carries nothing; the last one does.
	assert.equal(withAnswerContext([result("call-1")], "note", [asks("call-1", "call-2")])[0]!.lhContext, undefined);
	assert.equal(withAnswerContext([result("call-2")], "note", [asks("call-1", "call-2"), result("call-1")])[0]!.lhContext, "note");

	// On the wire it is one more block of the result: no message comes between question and answer.
	const wire = toLlmMessages([asks("call-1"), stored] as unknown as AgentMessage[]);
	assert.deepEqual(wire.map(message => message.role), ["assistant", "toolResult"]);
	assert.deepEqual(wire[1]!.content, [{ type: "text", text: "answered" }, { type: "text", text: "note" }]);
	assert.equal("lhContext" in wire[1]!, false);
	assert.deepEqual(toLlmMessages([asks("call-1"), result("call-1")] as unknown as AgentMessage[])[1]!.content, [{ type: "text", text: "answered" }]);
});
