/**
 * ARCHIVED PAGES (FORK): compaction that keeps the old part of a session as page images.
 *
 * The renderer is a stub here (the real one is a separate service); the model is pi-ai's faux
 * provider. Pinned:
 * - an archive compaction stores the small reference in the marker and the pages in a file
 *   beside the record, never in it;
 * - the next request's head is the lead-in, then the pages in order, then any summary;
 * - the summary takes over for any renderer failure, a timeout, no URL and a model without
 *   image input;
 * - a conversation that needs more than the budget keeps the newest part as pages and has the
 *   older part summarized, saying so in the marker;
 * - the estimate right after a compaction counts the pages; deleting the session deletes them;
 * - a missing or broken archive file never breaks a turn;
 * - plugin notes never reach the renderer, and the tutor's `send_to_user` words and the
 *   learner's answers read as a transcript.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it, type TestContext } from "node:test";

// ── the seam, BEFORE any config-loading import (the birth-stamp discipline) ─
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-snapcompact-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const { chatStore } = await import("../src/store/chats.ts");
const { readChatArchive, writeChatArchive } = await import("../src/store/chat-archives.ts");
const { ensureCompacted, projectedContextTokens } = await import("../src/server/compaction.ts");
import type { CompactionDeps } from "../src/server/compaction.ts";
const { httpRenderer, snapcompactFromEnv, withArchivePages } = await import("../src/server/snapcompact.ts");
import type { PageRenderer, RenderRequest, RenderResult } from "../src/server/snapcompact.ts";
const { activeCompactionOf, newAnswerResult, newArchiveMarker, newUserMessage, toLlmMessages, newMessageId } = await import("../src/core/index.ts");
const { archiveMarkerContent, archiveRefOf } = await import("../src/core/archive.ts");
import type { ArchiveRef } from "../src/core/archive.ts";
import type { LhMessage } from "../src/core/index.ts";
const { toArchiveMessages } = await import("../src/core/archive-messages.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

// ── fixtures ────────────────────────────────────────────────────────────────

/** No provider count: the estimate runs over the text, as it does right after a compaction. */
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const USAGE = { input: 1_000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 1_500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** A tutor message the way Claude writes it: through send_to_user. */
function tutorSays(text: string, callId = newMessageId()): LhMessage {
	return {
		id: newMessageId(),
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name: "send_to_user", arguments: { message: text } }],
		api: "anthropic-messages", provider: "anthropic", model: "x", usage: NO_USAGE, stopReason: "toolUse", timestamp: Date.now(),
	} as LhMessage;
}

function ack(callId: string): LhMessage {
	return { id: newMessageId(), role: "toolResult", toolCallId: callId, toolName: "send_to_user", content: [{ type: "text", text: "Message received for display." }], isError: false, timestamp: Date.now() } as LhMessage;
}

/** A turn: the tutor says something (with its acknowledgement), the learner answers. */
function exchange(label: string, kb = 60): LhMessage[] {
	const call = `call_${label}`;
	return [tutorSays(`Tutor ${label}: ${"t".repeat(kb * 1024)}`, call), ack(call), newUserMessage(`Learner ${label}: ${"l".repeat(10)}`)];
}

const MODEL = { provider: "faux", api: "anthropic-messages", id: "test", contextWindow: 1_000_000, input: ["text", "image"] };

let summaryCalls: string[] = [];
const summaryUsage = { input: 7_000, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 7_300, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

const depsOf = (chatId: string, renderPages: PageRenderer | undefined, over: Partial<CompactionDeps> = {}): CompactionDeps => ({
	chatStore,
	engine: { model: MODEL } as never,
	modelId: "faux:test",
	kind: "teach",
	thresholdTokens: 100_000,
	systemPromptTokens: 100,
	summarize: async (prompt) => {
		summaryCalls.push(prompt);
		return { summary: "SUMMARY of the older part.", usage: summaryUsage };
	},
	...(renderPages ? { renderPages } : {}),
	...over,
});

/** A stub renderer: three fake pages (4,761 tokens each, as priced for Claude), `from` as asked. */
function stubRenderer(options: { from?: (request: RenderRequest) => number; fail?: Error } = {}): { render: PageRenderer; requests: RenderRequest[] } {
	const requests: RenderRequest[] = [];
	const render: PageRenderer = async (request) => {
		requests.push(request);
		if (options.fail) throw options.fail;
		const frames = [0, 1, 2].map((n) => ({ data: `UEFHRQ${n}`.padEnd(16, "A"), mimeType: "image/png" as const, width: 1932, height: 1920, tokens: 4_761 }));
		const result: RenderResult = { frames, chars: 12_345, text: request.messages.map((m) => JSON.stringify(m)).join("\n"), from: options.from?.(request) ?? 0 };
		return result;
	};
	return { render, requests };
}

/** A chat whose record projects far over the test threshold, 8 exchanges long. */
function longChat(label: string, mutate?: (messages: LhMessage[]) => void): { id: string; messages: LhMessage[] } {
	const chat = chatStore.createChat(label);
	const messages = [newUserMessage("Hello, teach me."), ...Array.from({ length: 8 }, (_, i) => exchange(String(i + 1))).flat()];
	mutate?.(messages);
	chatStore.saveMessages(chat.id, messages);
	return { id: chat.id, messages };
}

const archiveFile = (chatId: string, id: string) => path.join(TMP_DATA, "chat-archives", chatId, `${id}.json`);

function markerOf(chatId: string) {
	const marker = activeCompactionOf(chatStore.getChat(chatId)!.messages);
	assert.ok(marker, "a compaction marker was written");
	return marker;
}

/** One real turn through the chat handler with a scripted model; returns the messages the model was sent. */
async function runTurn(chatId: string, text: string): Promise<Array<{ role: string; content: unknown }>> {
	chatStore.saveSettings(chatId, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	let seen: Array<{ role: string; content: unknown }> = [];
	const faux = createFauxCore({});
	faux.setResponses([
		(context) => {
			seen = context.messages as typeof seen;
			return fauxAssistantMessage([fauxText("I read the pages.")]);
		},
	]);
	const request = new Request("http://localhost/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chatId, input: { type: "text", text } }) });
	const response = await handleChatRequest(request, (opts) => createTeacherAgent(undefined, { engine: { model: faux.getModel(), streamFn: faux.streamSimple }, messages: opts.messages }));
	assert.equal(response.status, 200);
	// The turn is a background object; drain its wire so it has settled (and saved) when this returns.
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	return seen;
}

// ── the laws ────────────────────────────────────────────────────────────────

describe("archive compaction", () => {
	it("stores a small reference in the marker and the pages in a file, never in the record", async () => {
		const { id: chatId, messages } = longChat("archive: stored");
		summaryCalls = [];
		const stub = stubRenderer();
		await ensureCompacted(depsOf(chatId, stub.render), chatId);

		const marker = markerOf(chatId);
		const ref = archiveRefOf(marker.details)!;
		assert.ok(ref, "the marker carries the archive reference");
		assert.equal(ref.frames, 3);
		assert.equal(ref.tokens, 3 * 4_761);
		assert.equal(ref.chars, 12_345);
		assert.equal(ref.model, "faux:test");
		assert.equal(ref.firstMessageId, messages[0]!.id, "everything before the kept tail fits, so the pages start at the first message");
		const cut = messages.findIndex((m) => m.id === marker.details.firstKeptMessageId);
		assert.equal(ref.lastMessageId, messages[cut - 1]!.id, "the pages end where the kept tail begins");
		assert.equal(summaryCalls.length, 0, "no summary is written when the pages take everything");
		assert.match(marker.content, /ARCHIVED/);
		assert.ok(!marker.content.includes("Summary of the part before the pages"), "no summary section when none was needed");

		// The record stays small: no page data, no archive text.
		const recordText = fs.readFileSync(path.join(TMP_DATA, "chats", `${chatId}.json`), "utf-8");
		assert.ok(!recordText.includes("UEFHRQ0"), "page data is not in the record");
		assert.ok(!recordText.includes("lhArchive"));

		// The file beside it holds the pages and the text, privately.
		const file = archiveFile(chatId, ref.id);
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.deepEqual(fs.readdirSync(path.dirname(file)), [`${ref.id}.json`], "written atomically: no temp file is left");
		const stored = readChatArchive(chatId, ref.id)!;
		assert.equal(stored.frames.length, 3);
		assert.equal(stored.frames[0]!.data, "UEFHRQ0AAAAAAAAA");
		assert.ok(stored.text.length > 0);
	});

	it("asks the renderer for the whole span before the tail, within the budget, without plugin notes", async () => {
		const { id: chatId, messages } = longChat("archive: request", (all) => {
			// A plugin note rides a learner message as lhContext; it is background for one turn.
			(all[2] as { lhContext?: string }).lhContext = "PLUGIN-NOTE-DO-NOT-ARCHIVE";
		});
		const stub = stubRenderer();
		await ensureCompacted(depsOf(chatId, stub.render, { thresholdTokens: 100_000 }), chatId);

		assert.equal(stub.requests.length, 1);
		const [request] = stub.requests;
		assert.equal(request!.maxFrames, 80);
		assert.equal(request!.maxTokens, 40_000, "40% of the threshold");
		assert.deepEqual(request!.model, { api: "anthropic-messages", provider: "faux", id: "test" });
		assert.ok(!JSON.stringify(request!.messages).includes("PLUGIN-NOTE-DO-NOT-ARCHIVE"));
		const cut = messages.findIndex((m) => m.id === markerOf(chatId).details.firstKeptMessageId);
		assert.equal(request!.messages.length, toArchiveMessages(messages.slice(0, cut)).messages.length);
	});

	it("keeps the newest part as pages and summarizes the older part when the span needs more than the budget", async () => {
		const { id: chatId, messages } = longChat("archive: split");
		summaryCalls = [];
		// The renderer draws only from the 7th printable message on: the tutor and the learner of the 3rd exchange.
		const stub = stubRenderer({ from: (request) => request.messages.length - 5 });
		await ensureCompacted(depsOf(chatId, stub.render), chatId);

		const marker = markerOf(chatId);
		const ref = archiveRefOf(marker.details)!;
		const first = messages.findIndex((m) => m.id === ref.firstMessageId);
		assert.ok(first > 0, "the pages start after the beginning");
		assert.equal(summaryCalls.length, 1, "the older part is summarized once");
		// "Tutor 3:" / "Learner 3:" label the fixture messages; acknowledgements carry none, so look back to the nearest.
		const labelAt = (index: number): string => {
			for (let i = index; i >= 0; i--) {
				const label = /(Tutor|Learner) \w+:/.exec(JSON.stringify(messages[i]!.content));
				if (label) return label[0];
			}
			throw new Error("no label");
		};
		assert.ok(summaryCalls[0]!.includes(labelAt(1)), "the summary input holds the older part");
		assert.ok(summaryCalls[0]!.includes(labelAt(first - 1)), "up to where the pages start");
		assert.ok(!summaryCalls[0]!.includes(labelAt(first)), "and not the part the pages carry");
		assert.match(marker.content, /Summary of the part before the pages\nSUMMARY of the older part\./);
		assert.ok(ref.startsAt && marker.content.includes(ref.startsAt), "the marker says where the pages start");
		assert.ok(chatStore.getChat(chatId)!.turns?.some((turn) => turn.messageId === marker.id), "the summary call's usage is logged against the marker");

		// On the wire the summary follows the pages and says what it covers.
		const wire = toLlmMessages(withArchivePages(chatId, chatStore.getChat(chatId)!.messages, { imageInput: true, maxTextChars: 1_000 }) as never);
		const head = wire.find((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "image"))!;
		const blocks = head.content as Array<{ type: string; text?: string }>;
		assert.equal(blocks.at(-1)!.type, "text");
		assert.match(blocks.at(-1)!.text!, /BEFORE the archived part[\s\S]*SUMMARY of the older part\./);
	});

	it("falls back to the summary, with one warning, when the renderer fails, times out or draws nothing", async (t: TestContext) => {
		const warn = t.mock.method(console, "warn", () => undefined);
		// A renderer that never answers: the real client times out and the summary takes over.
		const hung = http.createServer(() => undefined);
		await new Promise<void>((resolve) => hung.listen(0, "127.0.0.1", resolve));
		const { port } = hung.address() as { port: number };
		const cases: Array<[string, PageRenderer]> = [
			["error", stubRenderer({ fail: new Error("boom") }).render],
			["timeout", httpRenderer(`http://127.0.0.1:${port}`, 80)],
			["nothing drawn", async () => ({ frames: [], chars: 0, text: "", from: 0 })],
		];
		try {
			for (const [label, render] of cases) {
				warn.mock.resetCalls();
				summaryCalls = [];
				const { id: chatId } = longChat(`archive: fallback ${label}`);
				await ensureCompacted(depsOf(chatId, render), chatId);
				const marker = markerOf(chatId);
				assert.equal(archiveRefOf(marker.details), undefined, `${label}: no archive reference`);
				assert.match(marker.content, /SUMMARY of the older part/, `${label}: the summary is the marker`);
				assert.equal(summaryCalls.length, 1, `${label}: summarized as before`);
				assert.ok(!fs.existsSync(path.join(TMP_DATA, "chat-archives", chatId)), `${label}: no archive file`);
				const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("snapcompact"));
				assert.equal(lines.length, 1, `${label}: exactly one warning line`);
				assert.match(lines[0]!, new RegExp(`\\[chat ${chatId}\\].*summarizing instead`));
			}
		} finally {
			hung.closeAllConnections();
			hung.close();
		}
	});

	it("summarizes as before without a renderer URL, and with a model that cannot read images", async (t: TestContext) => {
		const warn = t.mock.method(console, "warn", () => undefined);
		delete process.env.LH_SNAPCOMPACT_URL;
		assert.equal(snapcompactFromEnv(), undefined, "no URL, no renderer");
		const none = longChat("archive: no url");
		summaryCalls = [];
		await ensureCompacted(depsOf(none.id, snapcompactFromEnv()), none.id);
		assert.equal(archiveRefOf(markerOf(none.id).details), undefined);
		assert.equal(summaryCalls.length, 1);
		assert.equal(warn.mock.calls.length, 0, "a renderer that was never configured is not a fallback to report");

		process.env.LH_SNAPCOMPACT_URL = "http://snapcompact.invalid:3020";
		assert.equal(typeof snapcompactFromEnv(), "function");
		delete process.env.LH_SNAPCOMPACT_URL;

		const textOnly = longChat("archive: text-only model");
		const stub = stubRenderer();
		summaryCalls = [];
		await ensureCompacted(depsOf(textOnly.id, stub.render, { engine: { model: { ...MODEL, input: ["text"] } } as never }), textOnly.id);
		assert.equal(stub.requests.length, 0, "the renderer is not asked");
		assert.equal(archiveRefOf(markerOf(textOnly.id).details), undefined);
		assert.equal(summaryCalls.length, 1);
		const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("snapcompact"));
		assert.equal(lines.length, 1);
		assert.match(lines[0]!, /cannot read images/);
	});

	it("folds an expanded archive into bounded Codex requests, without losing the tail or usage", async () => {
		const { id } = longChat("archive: expanded", messages => {
			messages.unshift(newUserMessage(`START${"𠮟".repeat(230_000)}END`));
		});
		await ensureCompacted(depsOf(id, stubRenderer().render), id);
		const archive = markerOf(id);
		assert.ok(archiveRefOf(archive.details));
		const growth = Array.from({ length: 12 }, (_, i) => exchange(`new${i + 1}`)).flat();
		chatStore.saveMessages(id, [...chatStore.getChat(id)!.messages, ...growth]);
		const model = { ...MODEL, provider: "openai-codex-subscription", id: "gpt-6.3-astra", contextWindow: 1_000_000, maxTokens: 128_000 };
		const prompts: string[] = [];
		const deps = depsOf(id, stubRenderer({ fail: new Error("offline") }).render, {
			engine: { model } as never,
			summarize: async prompt => {
				prompts.push(prompt);
				return { summary: `PART ${prompts.length} DONE`, usage: summaryUsage };
			},
		});
		await ensureCompacted(deps, id);
		assert.ok(prompts.length > 1);
		for (const [i, prompt] of prompts.entries()) {
			assert.ok(Buffer.byteLength(prompt) < 872_000);
			assert.ok(!/[\ud800-\udfff]/u.test(prompt), "no broken surrogate pairs");
			if (i) assert.ok(prompt.includes(`PART ${i} DONE`));
		}
		assert.equal(prompts.join("").split("𠮟").length - 1, 230_000);
		const marker = markerOf(id);
		assert.ok(marker.content.endsWith(`PART ${prompts.length} DONE`));
		assert.equal(chatStore.getChat(id)!.turns?.find(t => t.messageId === marker.id)?.steps.length, prompts.length);
		assert.ok(!prompts.join("").includes("Learner new12:"), "kept tail is not summarized");
	});

	it("retains the last archive if a later Codex summary part is empty", async () => {
		const { id } = longChat("archive: interrupted");
		await ensureCompacted(depsOf(id, stubRenderer().render), id);
		const archive = markerOf(id);
		const growth = Array.from({ length: 15 }, (_, i) => exchange(`new${i + 1}`)).flat();
		chatStore.saveMessages(id, [...chatStore.getChat(id)!.messages, ...growth]);
		const model = { ...MODEL, provider: "openai-codex-subscription", id: "gpt-6.3-astra", maxTokens: 128_000 };
		let calls = 0;
		await ensureCompacted(depsOf(id, undefined, {
			engine: { model } as never,
			summarize: async () => ({ summary: ++calls === 1 ? "partial" : "", usage: summaryUsage }),
		}), id);
		assert.equal(calls, 2);
		assert.equal(markerOf(id).id, archive.id);
		assert.ok(fs.existsSync(archiveFile(id, archiveRefOf(archive.details)!.id)));
	});

	it("re-reads the whole span from the record at the next compaction and keeps only the newest archive", async () => {
		const { id: chatId, messages } = longChat("archive: chained");
		const stub = stubRenderer();
		await ensureCompacted(depsOf(chatId, stub.render), chatId);
		const firstRef = archiveRefOf(markerOf(chatId).details)!;
		const grown = [...chatStore.getChat(chatId)!.messages, ...Array.from({ length: 6 }, (_, i) => exchange(`g${i + 1}`)).flat()];
		chatStore.saveMessages(chatId, grown);
		await ensureCompacted(depsOf(chatId, stub.render), chatId);

		assert.equal(stub.requests.length, 2);
		const second = stub.requests[1]!;
		const printed = JSON.stringify(second.messages);
		assert.ok(printed.includes("Tutor 1:") && printed.includes("Tutor g1:"), "the second archive is built from the record, old part included");
		assert.ok(!printed.includes("ARCHIVED"), "an old archive marker is not part of the printed history");
		assert.ok(!printed.includes("UEFHRQ0"), "old pages are never carried forward");
		const ref = archiveRefOf(markerOf(chatId).details)!;
		assert.notEqual(ref.id, firstRef.id);
		assert.ok(!fs.existsSync(archiveFile(chatId, firstRef.id)), "the superseded archive file is removed");
		assert.ok(fs.existsSync(archiveFile(chatId, ref.id)));
		assert.equal(ref.firstMessageId, messages[0]!.id);
	});

	it("summarizes from the old pages onward when a later compaction cannot use the renderer", async () => {
		const { id: chatId, messages } = longChat("archive: then summary");
		await ensureCompacted(depsOf(chatId, stubRenderer({ from: (request) => request.messages.length - 5 }).render), chatId);
		const first = archiveRefOf(markerOf(chatId).details)!;
		const firstAt = messages.findIndex((m) => m.id === first.firstMessageId);
		chatStore.saveMessages(chatId, [...chatStore.getChat(chatId)!.messages, ...Array.from({ length: 6 }, (_, i) => exchange(`h${i + 1}`)).flat()]);
		summaryCalls = [];
		await ensureCompacted(depsOf(chatId, stubRenderer({ fail: new Error("down") }).render), chatId);
		const marker = markerOf(chatId);
		assert.equal(archiveRefOf(marker.details), undefined, "this compaction is a summary");
		assert.equal(summaryCalls.length, 1);
		// The summary input holds the old summary as prior context and every message from where the old pages began.
		assert.match(summaryCalls[0]!, /prior compaction summary[\s\S]*SUMMARY of the older part/);
		const labelAt = (index: number) => /(Tutor|Learner) \w+:/.exec(JSON.stringify(messages[index]!.content))![0];
		assert.ok(firstAt > 1, "the first compaction left an older part to the summary");
		assert.ok(summaryCalls[0]!.includes(labelAt(firstAt)), "the text of the old pages is summarized now");
		assert.ok(!summaryCalls[0]!.includes(labelAt(1)), "what lay before the old pages is only in the prior summary");
		assert.ok(!summaryCalls[0]!.includes("pages could not be loaded"), "the old marker's own text is not a summary input");
	});

	it("reuses an ordinary summary, without its header, for the part the pages did not take", async () => {
		const { id: chatId } = longChat("archive: after a summary");
		await ensureCompacted(depsOf(chatId, undefined), chatId); // renderer not configured: a summary
		assert.equal(archiveRefOf(markerOf(chatId).details), undefined);
		chatStore.saveMessages(chatId, [...chatStore.getChat(chatId)!.messages, ...Array.from({ length: 6 }, (_, i) => exchange(`k${i + 1}`)).flat()]);
		summaryCalls = [];
		// The pages start inside what the old summary already covers, so no new summary is written.
		await ensureCompacted(depsOf(chatId, stubRenderer({ from: () => 1 }).render), chatId);
		const marker = markerOf(chatId);
		assert.ok(archiveRefOf(marker.details), "this compaction is an archive");
		assert.equal(summaryCalls.length, 0);
		assert.match(marker.content, /Summary of the part before the pages\nSUMMARY of the older part\./);
		assert.ok(!marker.content.includes("SESSION HISTORY COMPACTED"), "the old marker's header is not carried along");
	});
});

describe("the wire", () => {
	/** A record with a finished archive compaction, written the way compaction writes it. */
	function archivedChat(label: string, frames: number, summary: string | null = null, file: "ok" | "missing" | "broken" = "ok") {
		const chat = chatStore.createChat(label);
		const old = [newUserMessage("old question"), tutorSays("old answer")];
		const keptCall = `call_kept_${label.replace(/\W/g, "")}`;
		const kept = [newUserMessage("kept question"), tutorSays("kept answer", keptCall), ack(keptCall)];
		const archiveId = `arc_test_${label.replace(/\W/g, "")}`;
		const ref: ArchiveRef = { id: archiveId, frames, tokens: frames * 4_761, chars: 321, firstMessageId: old[0]!.id, lastMessageId: old[1]!.id, startsAt: "2026-12-08 14:03 UTC", model: "faux:test" };
		const marker = newArchiveMarker(archiveMarkerContent(ref, summary), { firstKeptMessageId: kept[0]!.id, tokensBefore: 900_000, model: "faux:test", at: new Date().toISOString(), archive: ref });
		const pages = Array.from({ length: frames }, (_, n) => ({ data: `PAGE${n + 1}`.padEnd(12, "A"), mimeType: "image/png" as const, width: 1932, height: 1920, tokens: 4_761 }));
		if (file === "ok") writeChatArchive(chat.id, { version: 1, id: archiveId, createdAt: new Date().toISOString(), frames: pages, text: "¶user:old question\n¶ai:old answer" });
		if (file === "broken") {
			fs.mkdirSync(path.join(TMP_DATA, "chat-archives", chat.id), { recursive: true });
			fs.writeFileSync(archiveFile(chat.id, archiveId), "{ not json");
		}
		const messages = [...old, ...kept, marker];
		chatStore.saveMessages(chat.id, messages);
		return { chatId: chat.id, messages, ref, marker };
	}

	it("sends one head: the lead-in, then the pages in order, then the summary", () => {
		const { chatId, messages } = archivedChat("wire head", 3, "Before the pages the learner met X.");
		const wire = toLlmMessages(withArchivePages(chatId, messages, { imageInput: true, maxTextChars: 100 }) as never);
		const head = wire[0]!;
		assert.equal(head.role, "user");
		const blocks = head.content as Array<{ type: string; text?: string; data?: string }>;
		assert.deepEqual(blocks.map((b) => b.type), ["text", "image", "image", "image", "text"]);
		assert.match(blocks[0]!.text!, /archived instead of summarized/);
		assert.match(blocks[0]!.text!, /The 3 images below are its pages, oldest first; the first page begins at 2026-12-08 14:03 UTC/);
		assert.match(blocks[0]!.text!, /"¶user:" starts something the learner said/);
		assert.deepEqual(blocks.slice(1, 4).map((b) => b.data), ["PAGE1AAAAAAA", "PAGE2AAAAAAA", "PAGE3AAAAAAA"]);
		assert.match(blocks[4]!.text!, /BEFORE the archived part[\s\S]*Before the pages the learner met X\./);
		// The kept tail follows verbatim; the marker and the old messages are not sent again.
		assert.deepEqual(wire.slice(1).map((m) => m.role), ["user", "assistant", "toolResult"]);
		assert.ok(!JSON.stringify(wire).includes("old question"));
	});

	it("is the same bytes on every request, so the provider's prompt cache keeps matching", () => {
		const { chatId, messages } = archivedChat("wire stable", 2, "S");
		const reader = { imageInput: true, maxTextChars: 100 };
		const first = JSON.stringify(toLlmMessages(withArchivePages(chatId, messages, reader) as never));
		const again = JSON.stringify(toLlmMessages(withArchivePages(chatId, [...messages], reader) as never));
		assert.equal(first, again);
	});

	it("never changes the record: the pages ride a copy of the marker", () => {
		const { chatId, messages, marker } = archivedChat("wire copy", 2);
		const before = JSON.stringify(messages);
		const attached = withArchivePages(chatId, messages, { imageInput: true, maxTextChars: 100 });
		assert.notEqual(attached[messages.length - 1], marker, "a copy is returned");
		assert.equal(JSON.stringify(messages), before, "the input is untouched");
		assert.ok(!JSON.stringify(chatStore.getChat(chatId)!.messages).includes("PAGE1"));
	});

	it("gives a reader without image input the newest part of the archive text, within the budget", () => {
		const { chatId, messages } = archivedChat("wire text", 2);
		const wire = toLlmMessages(withArchivePages(chatId, messages, { imageInput: false, maxTextChars: 15 }) as never);
		const blocks = wire[0]!.content as Array<{ type: string; text?: string }>;
		assert.deepEqual(blocks.map((b) => b.type), ["text"]);
		assert.match(blocks[0]!.text!, /Its transcript is printed below/);
		assert.match(blocks[0]!.text!, /The oldest lines of the archive are left out here\.\]\n¶ai:old answer/);
		assert.ok(!blocks[0]!.text!.includes("¶user:old question"));
	});

	it("degrades to the marker's text when the archive file is missing or broken, and a turn still runs", async (t: TestContext) => {
		const warn = t.mock.method(console, "warn", () => undefined);
		const missing = archivedChat("wire missing", 2, "Earlier: the learner met X.", "missing");
		const broken = archivedChat("wire broken", 2, null, "broken");
		for (const { chatId, messages } of [missing, broken]) {
			const wire = toLlmMessages(withArchivePages(chatId, messages, { imageInput: true, maxTextChars: 100 }) as never);
			const head = wire[0]!.content as Array<{ type: string; text?: string }>;
			assert.equal(head.length, 1);
			assert.match(head[0]!.text!, /could not be loaded/);
		}
		assert.match((toLlmMessages(missing.messages as never)[0]!.content as Array<{ text: string }>)[0]!.text, /Earlier: the learner met X\./, "the summary survives in the marker's text");
		const warned = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("could not be read"));
		assert.equal(warned.length, 2, "one warning per archive");

		// A real turn on the missing archive runs and answers, with the marker's text as the head.
		const seen = await runTurn(missing.chatId, "continue");
		const head = seen.find((m) => m.role === "user" && JSON.stringify(m.content).includes("could not be loaded"));
		assert.ok(head, "the model got the marker's own text");
		assert.ok(chatStore.getChat(missing.chatId)!.messages.some((m) => m.role === "assistant"), "and answered");
	});

	it("reaches the model in the next request, and the record stays free of pages after the turn", async () => {
		const { chatId, ref } = archivedChat("wire turn", 3, "Summary line.");
		const seen = await runTurn(chatId, "what did we do?");

		const head = seen.find((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b: { type: string }) => b.type === "image"));
		assert.ok(head, "the request's head carries the pages");
		const blocks = head.content as Array<{ type: string; text?: string; data?: string }>;
		assert.deepEqual(blocks.map((b) => b.type), ["text", "image", "image", "image", "text"]);
		assert.deepEqual(blocks.filter((b) => b.type === "image").map((b) => b.data), ["PAGE1AAAAAAA", "PAGE2AAAAAAA", "PAGE3AAAAAAA"]);
		const saved = fs.readFileSync(path.join(TMP_DATA, "chats", `${chatId}.json`), "utf-8");
		assert.ok(!saved.includes("PAGE1AAAAAAA") && !saved.includes("lhArchive"), "nothing about the pages was persisted by the turn");
		assert.ok(saved.includes("I read the pages."), "the reply was");
		assert.equal(archiveRefOf(activeCompactionOf(chatStore.getChat(chatId)!.messages)!.details)?.id, ref.id);
	});
});

describe("the estimate", () => {
	it("counts the pages right after a compaction, and not twice when they are attached", async () => {
		const { id: chatId } = longChat("estimate");
		await ensureCompacted(depsOf(chatId, stubRenderer().render), chatId);
		const record = chatStore.getChat(chatId)!.messages;
		const ref = archiveRefOf(activeCompactionOf(record)!.details)!;

		const text = projectedContextTokens(record.map((m) => (m.role === "custom" && m.customType === "compaction" ? { ...m, details: { ...(m.details as object), archive: undefined } } : m)) as LhMessage[], 100);
		const withPages = projectedContextTokens(record, 100);
		assert.equal(withPages - text, ref.tokens, "the estimate adds the archive's tokens");
		assert.ok(ref.tokens >= 14_000);

		const attached = withArchivePages(chatId, record, { imageInput: true, maxTextChars: 1_000 });
		assert.equal(projectedContextTokens(attached as LhMessage[], 100), withPages, "pages riding the request are not counted again");
		assert.equal(projectedContextTokens(record, 100, undefined, 1, false) - text, Math.ceil(ref.chars / 4), "a reader without image input is charged the text");
	});

	it("does not add the pages once a reply has a real count", () => {
		const { chatId, messages } = (() => {
			const c = chatStore.createChat("estimate anchored");
			const ref: ArchiveRef = { id: "arc_x", frames: 3, tokens: 14_283, chars: 10, firstMessageId: "a", lastMessageId: "b", model: "faux:test" };
			const kept = newUserMessage("kept");
			const marker = newArchiveMarker(archiveMarkerContent(ref, null), { firstKeptMessageId: kept.id, tokensBefore: 1, at: "2026-12-08T00:00:00.000Z", archive: ref });
			const reply = { ...tutorSays("reply"), usage: { ...USAGE, input: 60_000, totalTokens: 60_500 } } as LhMessage;
			return { chatId: c.id, messages: [newUserMessage("old"), kept, marker, reply] };
		})();
		void chatId;
		assert.equal(projectedContextTokens(messages, 100), 60_500 + 0, "the provider's own count already holds the pages");
	});
});

describe("deleting a session", () => {
	it("deletes its archives", async () => {
		const { id: chatId } = longChat("delete me");
		await ensureCompacted(depsOf(chatId, stubRenderer().render), chatId);
		const ref = archiveRefOf(markerOf(chatId).details)!;
		assert.ok(fs.existsSync(archiveFile(chatId, ref.id)));
		const other = longChat("keep me");
		await ensureCompacted(depsOf(other.id, stubRenderer().render), other.id);
		const otherRef = archiveRefOf(markerOf(other.id).details)!;

		assert.equal(chatStore.deleteChat(chatId), true);
		assert.ok(!fs.existsSync(path.dirname(archiveFile(chatId, ref.id))), "the archive folder is gone");
		assert.equal(readChatArchive(chatId, ref.id), null, "and so is the cached copy");
		assert.ok(fs.existsSync(archiveFile(other.id, otherRef.id)), "another session's archive is untouched");
	});
});

describe("what is printed", () => {
	it("reads as a transcript: the tutor's words as text, answers as sentences, no notes, no thinking", () => {
		const answerCall = "call_quiz_1";
		const quizCall = { id: newMessageId(), role: "assistant", content: [
			{ type: "thinking", thinking: "SECRET THINKING", thinkingSignature: "sig" },
			{ type: "toolCall", id: answerCall, name: "quiz", arguments: { question: "Which particle?", options: [{ label: "が" }, { label: "を" }], correctAnswer: "が" } },
		], api: "anthropic-messages", provider: "anthropic", model: "x", usage: USAGE, stopReason: "toolUse", timestamp: 1 } as LhMessage;
		const answer = newAnswerResult(answerCall, "quiz", { kind: "quiz", answers: [{ index: 1, label: "を", value: "wo" }], optionOrder: { A: 1, B: 0 }, correct: false, confidence: 3, answeredAt: "x" });
		const said = tutorSays("説明です。\n\nAnswer: 日本語");
		const withNote = { ...newUserMessage("先生、はい。"), lhContext: "NOTE-FOR-THE-TUTOR" } as LhMessage;
		const failed = { ...tutorSays("never reached the model"), stopReason: "error" } as LhMessage;
		const { messages, sources } = toArchiveMessages([withNote, said, ack((said as { content: Array<{ id: string }> }).content[0]!.id), quizCall, answer, failed]);

		assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "assistant", "toolResult"]);
		assert.deepEqual(sources, [0, 1, 3, 4], "each archive message names its record message");
		assert.deepEqual(messages[1], { role: "assistant", content: [{ type: "text", text: "説明です。\n\nAnswer: 日本語" }] }, "send_to_user becomes plain tutor text and its acknowledgement is dropped");
		assert.deepEqual((messages[2] as { content: unknown[] }).content.map((b) => (b as { type: string }).type), ["toolCall"], "thinking is dropped, the question call stays");
		assert.equal((messages[3] as { content: Array<{ text: string }> }).content[0]!.text, 'The learner chose "を" (shown as A). That is wrong. Stated confidence: 3.');
		const all = JSON.stringify(messages);
		assert.ok(!all.includes("NOTE-FOR-THE-TUTOR") && !all.includes("SECRET THINKING") && !all.includes("never reached the model") && !all.includes("Message received"));
	});
});
