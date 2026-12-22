/** GPT Live says when it wants the lesson, never what for. This reads the last moments of the
 * call with the lesson beside it and decides: one short request to the tutor's own model, at
 * low effort, because the learner is waiting on the line. */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ChatRecord } from "../../core/contracts.ts";
import type { LiveTranscriptEntry } from "../../core/contracts/live.ts";
import { promptBudget } from "../../core/compaction.ts";
import { resolveConversationSpec } from "../../core/settings-resolution.ts";
import { sideChatLessonDocument } from "../../core/side-chat.ts";
import { piEngineForSpec } from "../../agent/models.ts";
import { streamSideAnswer } from "../../agent/side-chat.ts";
import { isSubscriptionProvider } from "../../agent/subscription-connections.ts";
import { projectNativePoseMessages } from "../antigravity-pose.ts";
import { providerKeyPresent } from "../keys.ts";
import { refreshConnectionCatalog } from "../model-catalog.ts";
import { effectiveSettings, stores } from "../stores.ts";
import { extractAnswer } from "./speech-extract.ts";

// Too long is cut, never refused: the learner has already heard that something is coming.
const say = z.unknown().transform((value) => typeof value === "string" ? value.trim().slice(0, 600) : "");
const words = (max: number) => z.string().transform((value) => value.trim().slice(0, max)).pipe(z.string().min(1));
const DecisionSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("reply"), say }),
	z.object({ action: z.literal("exercise"), request: words(400), when: z.enum(["now", "next"]).catch("next"), say }),
	z.object({ action: z.literal("answer"), answer: words(200), say }),
	z.object({ action: z.literal("ignore") }),
]);
export type LiveDecision = z.infer<typeof DecisionSchema>;

const INSTRUCTIONS = `You stand between a live voice tutor and the lesson on the learner's screen. The voice is talking with the learner right now and has turned to you. You get the lesson, the last moments of the call as a machine transcript (it can be wrong) and what is open on screen. Decide what the voice needs and reply with ONE JSON object and nothing else.

{"action":"exercise","request":"…","when":"next","say":"…"}
The lesson's tutor puts an exercise on screen. Use it when the learner wants to practise, hear, read, write or see something, in any words or language, when the voice announced an exercise, or when they want to leave the open question. request: what to set up and why, in one or two sentences, from what came up in the call: which words, which point, which skill. when: "now" if no question is open, or if they want to leave the open one; otherwise "next", which means right after it.

{"action":"answer","answer":"…","say":""}
Only while a multiple-choice question is open and the learner has just chosen: the option's letter or its words, as they said it. Never correct or improve it.

{"action":"reply","say":"…"}
Everything else the learner should hear: an answer from the lesson, the plan or their records.

{"action":"ignore"}
Nothing was meant for the tutor: they talked to someone else, thought aloud, or there was only noise.

say: at most two short sentences that work by ear, in the language of the call, spoken as the tutor. For "next", say that it comes after the open question. Never give away, confirm or narrow down the answer to an open question. Never mention JSON, a backend, or a command to use.`;

const spoken = (entries: readonly LiveTranscriptEntry[]) =>
	entries.slice(-14).map(({ role, text }) => `${role === "user" ? "Learner" : "Voice"}: ${text.slice(-600)}`).join("\n");

/** The JSON in a reply. A model that answers in prose has answered the learner. */
export function readDecision(text: string): LiveDecision {
	const from = text.indexOf("{"), to = text.lastIndexOf("}");
	if (from >= 0 && to > from) {
		try { return DecisionSchema.parse(JSON.parse(text.slice(from, to + 1))); } catch { /* prose, or a broken object */ }
	}
	const prose = from < 0 ? text.trim().slice(0, 600) : "";
	if (!prose) throw new Error("The lesson gave no usable reply.");
	return { action: "reply", say: prose };
}

export async function decide(record: ChatRecord, call: readonly LiveTranscriptEntry[], open: string | undefined, signal: AbortSignal): Promise<LiveDecision> {
	const conversation = resolveConversationSpec(record.settings, effectiveSettings().models.strong);
	if (!conversation) throw new Error("No tutor model is set up.");
	if (isSubscriptionProvider(conversation.provider)) await refreshConnectionCatalog(conversation.provider);
	if (!providerKeyPresent(conversation.provider)) throw new Error("The tutor's model is not connected.");
	const engine = piEngineForSpec({ ...conversation, thinkingLevel: "low" }, false);
	const answered = extractAnswer(record.messages.at(-1));
	const moment = [
		`<call>\n${spoken(call)}\n</call>`,
		answered ? `Answered on screen just now, on the card before the open one: ${answered}` : "",
		open ? `Open on screen, not answered: ${open}` : "No question is open on screen.",
		record.liveRequest ? `Already asked for, and coming after what is open now: ${record.liveRequest.request}` : "",
	].filter(Boolean).join("\n\n");
	let lesson = sideChatLessonDocument(projectNativePoseMessages(record), record.tree);
	const room = promptBudget(engine.model.contextWindow, engine.model) * 3 - INSTRUCTIONS.length - moment.length;
	if (engine.model.contextWindow > 0 && lesson.length > room) lesson = lesson.slice(-Math.max(0, room));
	const id = randomUUID();
	// The lesson stands before everything that changes from one question to the next, so providers can reuse it.
	const result = await streamSideAnswer({ engine, instructions: `${INSTRUCTIONS}\n\n<lesson>\n${lesson}\n</lesson>`, turns: [{ role: "user", text: moment }], signal, chatId: record.id, runId: id });
	if (result.usage) {
		stores.chatStore.appendTurnUsage(record.id, { id, messageId: id, at: new Date().toISOString(), model: `${engine.model.provider}:${engine.model.id}`, steps: [{
			inputTokens: result.usage.input, outputTokens: result.usage.output, cacheReadTokens: result.usage.cacheRead,
			cacheWriteTokens: result.usage.cacheWrite, cacheWrite1hTokens: result.usage.cacheWrite1h ?? 0, reasoningTokens: result.usage.reasoning ?? 0,
		}] });
	}
	if (result.outcome !== "done") throw new Error(result.errorMessage ?? "The lesson could not be reached.");
	return readDecision(result.text);
}
