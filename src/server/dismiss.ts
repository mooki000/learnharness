/** Sets one open question or problem aside without waking the tutor (the dismiss route's
 * own rules, described there). Voice requests use it to leave the card that is open. */
import { assertPluginQuestionInputAllowed, ChatInputError, dismissAppends, type DismissInput } from "../core/input-events.ts";
import { emit } from "../core/events.ts";
import { parkDismissal } from "./dismissal-park.ts";
import { preparePluginQuestionDismissal } from "./plugin-questions.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { abortTurn } from "./turn-runs.ts";

export function dismissInput(chatId: string, input: DismissInput): Response {
	const chat = stores.chatStore.getChat(chatId);
	if (!chat) return Response.json({ error: "Unknown chat" }, { status: 404 });
	try {
		assertPluginQuestionInputAllowed(chat.messages, input);
		const appends = input.type === "dismiss-plugin-question" ? preparePluginQuestionDismissal(chat, input) : undefined;
		// A running turn owns persistence. Native targets can still materialize
		// at settle, so retain their park-only behavior. Plugin targets were
		// validated above: no await separates that check, the park, and abort.
		// Preparation keeps ownership until its actual callback cleanup; the
		// existing settle/finally path applies the parked cancellation.
		if (isTurnRunning(chatId)) {
			parkDismissal(chatId, input);
			if (appends) abortTurn(chatId);
			return Response.json({ ok: true, parked: true }, { status: 202 });
		}
		// Write-ahead, turn-less: the record is the only state that moves.
		// No teacher request runs here. Side exchanges remain pending for the
		// next budget-checked call, never pre-published into compaction history.
		stores.chatStore.saveMessages(chatId, [...chat.messages, ...(appends ?? dismissAppends(chat, input))]);
	} catch (error) {
		if (error instanceof ChatInputError) return Response.json({ error: error.message }, { status: 400 });
		throw error;
	}
	emit("record-changed", { chatId });
	return Response.json({ ok: true });
}
