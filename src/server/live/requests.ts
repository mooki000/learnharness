/** Brings what the voice asked for onto the learner's screen. One request waits per lesson,
 * the newest wins, and it is saved with the lesson, so a restart or the end of the call
 * loses nothing. It goes with the learner's next answer (chat-handler.ts), or starts a
 * turn of its own as soon as the screen is free. */
import { randomUUID } from "node:crypto";
import { voiceRequestText, newestVoiceTurns } from "../../core/live-note.ts";
import { emit, subscribe } from "../../core/events.ts";
import { activeProblemOf, danglingQuestionOf, hasUnresolvedQuestion, pendingPluginQuestionOf, type LhMessage } from "../../core/native-messages.ts";
import { toolQuestionKind } from "../../core/pending.ts";
import { dismissedAnswer } from "../../core/question-core.ts";
import { handleChatInput } from "../chat-handler.ts";
import { compactionInFlight } from "../compaction.ts";
import { dismissInput } from "../dismiss.ts";
import { stores } from "../stores.ts";
import { isTurnRunning } from "../turn-liveness.ts";
import { answerOnItsWay } from "./presence.ts";

/** `started`: the lesson works on it. `waiting`: after the open question or the running turn. */
export type RequestOutcome = "started" | "waiting";

const waitingFor = (chatId: string) => stores.chatStore.getChat(chatId)?.liveRequest;

/** The card the learner is on, by its id: the first one of a set that has no answer. */
export function openCardOf(messages: readonly LhMessage[]): string | undefined {
	return pendingPluginQuestionOf(messages)?.questionId ?? danglingQuestionOf(messages)?.toolCallId;
}

/** `card`: what was open when the learner asked. If they have gone on since, nothing is set aside. */
export async function requestExercise(chatId: string, request: string, when: "now" | "next", card?: string): Promise<RequestOutcome> {
	const store = stores.chatStore;
	const record = store.getChat(chatId);
	if (!record) throw new Error("This lesson is gone.");
	store.setLiveRequest(chatId, record.liveRequest?.id, { id: randomUUID(), request, ...newestVoiceTurns(record.liveTranscript ?? []) });
	stuck.delete(chatId);
	emit("record-changed", { chatId });
	if (when === "now" && !isTurnRunning(chatId) && !answerOnItsWay(chatId) && openCardOf(record.messages) === card) setCardsAside(chatId);
	return startWaiting(chatId);
}

/** The learner said they want to leave what is open: every card of the set, unanswered. */
function setCardsAside(chatId: string) {
	for (;;) {
		const messages = stores.chatStore.getChat(chatId)?.messages ?? [];
		const plugin = pendingPluginQuestionOf(messages), core = danglingQuestionOf(messages);
		const done = plugin ? dismissInput(chatId, { type: "dismiss-plugin-question", questionId: plugin.questionId, occurrence: plugin.occurrence })
			: core ? dismissInput(chatId, { type: "dismiss", toolCallId: core.toolCallId, answer: dismissedAnswer(toolQuestionKind(core.tool), questionText(core.input)) })
				: undefined;
		if (!done?.ok) return;
	}
}
const questionText = (input: unknown) => typeof (input as { question?: unknown } | null)?.question === "string" ? (input as { question: string }).question : "";

const starting = new Set<string>();
/** Lessons in which a request could not start, with their length at that moment. It is tried again
 * once the lesson has moved on: the failed start ends like a turn, which would try it at once. */
const stuck = new Map<string, number>();

/** Starts the waiting request if nothing is in its way. */
export async function startWaiting(chatId: string): Promise<RequestOutcome> {
	const record = stores.chatStore.getChat(chatId), request = record?.liveRequest;
	if (!request) return "started";
	if (starting.has(chatId) || stuck.get(chatId) === record.messages.length || isTurnRunning(chatId) || compactionInFlight(chatId)
		|| hasUnresolvedQuestion(record.messages) || activeProblemOf(record.messages)) return "waiting";
	starting.add(chatId);
	stuck.set(chatId, record.messages.length);
	let response: Response;
	try { response = await handleChatInput(chatId, { type: "text", text: voiceRequestText(request.request) }, undefined, undefined, undefined, { voiceRequest: request.id }); }
	finally { starting.delete(chatId); }
	const now = waitingFor(chatId);
	// Lost a race with another turn: that turn's end tries again. Anything else needs the learner.
	if (now?.id === request.id && response.status !== 409) {
		const { error } = await response.json().catch(() => ({})) as { error?: string };
		throw new Error(error || "The lesson could not start this exercise.");
	}
	stuck.delete(chatId);
	if (!now) return "started";
	// A newer wish came in while this one was starting.
	return now.id === request.id ? "waiting" : startWaiting(chatId);
}

export function cancelRequest(chatId: string, id: string): boolean {
	if (!stores.chatStore.setLiveRequest(chatId, id, undefined)) return false;
	emit("record-changed", { chatId });
	return true;
}

/** A request also has to start when the call is long over, so this listens once per server. */
const KEY = Symbol.for("lh.live.requests");
export function watchRequests() {
	const g = globalThis as typeof globalThis & { [KEY]?: () => void };
	g[KEY] ??= subscribe((event) => {
		// The end of a turn or a summary frees the screen, and so does a card the learner discards.
		const free = event.type === "turn-settled" || event.type === "record-changed" || (event.type === "compaction-changed" && !(event as { running?: boolean }).running);
		const chatId = (event as { chatId?: string }).chatId;
		if (!free || !chatId || !waitingFor(chatId)) return;
		// After the settle has finished, not inside it.
		setTimeout(() => { void startWaiting(chatId).catch((error) => console.warn(`[live] request waits (${chatId}): ${error instanceof Error ? error.message : String(error)}`)); }, 0);
	});
}
