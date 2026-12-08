/**
 * FORK EXTENSION (not part of the upstream plugin API): per-message plugin background.
 *
 * Before a learner's message or answer goes to the model, every active plugin whose backend
 * registered an operation named `turnContext` is asked for background on it. What it
 * returns is stored on that message as `lhContext` (app-only, never shown to the learner)
 * and reaches the model as an extra text block of the same message at the one wire seam
 * (toLlmMessages): on the learner's message, or inside the result of the answered question.
 * It is never a message of its own, so nothing comes between a question and its answer.
 *
 * It is asked once, when the input is sent. Retries and later turns reuse the stored text,
 * so what the provider has cached keeps matching. An answer that leaves another question
 * open wakes no turn and carries nothing. It is deliberately not asked for steers, retries
 * or continuations.
 *
 * Input that was spoken in Live Voice carries `live: true` in what the plugin is asked, so a
 * plugin can tell a spoken turn from a typed one. It is not stored with the message.
 *
 * For an answer the plugin is also told what was answered (`answer`), so its background can
 * be about that answer, for example what it remembers of the same mistake. The answer is not
 * in the session record yet when the plugin is asked.
 *
 * A plugin without the operation, one that fails, and one slower than the limit all add
 * nothing: a lesson never waits on, or breaks because of, a plugin's background.
 */
import type { PluginAgentKind, PluginInfo } from "../core/plugins.ts";

export const TURN_CONTEXT_OPERATION = "turnContext";
const TURN_CONTEXT_TIMEOUT_MS = 5000;
const TURN_CONTEXT_MAX_CHARS = 4000;

export interface TurnContextInput {
	chatId: string;
	agent: PluginAgentKind;
	/** `message`: the learner sent a message (typed, or spoken when `live` is set). `answer`: the learner answered a question. */
	kind: "message" | "answer";
	/** The learner's message as typed or as the live call wrote it down; empty for an answer. */
	text: string;
	/** Present, and true, only when the input was spoken in Live Voice (a delegated spoken turn). Absent for typed turns. */
	live?: true;
	/** Only for an answer: what the learner answered, as the app received it, without image
	 *  bytes. A core question gives its graded answer (`questionText`, `answers`, `correct`,
	 *  `dontKnow`, `text`); a plugin question gives its own answer value. */
	answer?: unknown;
}
interface TurnContextHost {
	list(): Pick<PluginInfo, "id" | "manifest" | "enabled" | "status">[];
	call(id: string, operation: string, input?: unknown): Promise<unknown>;
}

export async function gatherTurnContext(host: TurnContextHost, input: TurnContextInput, timeoutMs = TURN_CONTEXT_TIMEOUT_MS): Promise<string | undefined> {
	if (input.kind !== "answer" && !input.text.trim()) return undefined;
	const { promise: late, resolve: expire } = Promise.withResolvers<undefined>();
	const timer = setTimeout(expire, timeoutMs);
	try {
		const notes = await Promise.all(host.list().filter(plugin => plugin.enabled && plugin.status === "active").map(plugin => Promise.race([
			// The call is made inside the chain so that a synchronous refusal is ignored like any other.
			Promise.resolve().then(() => host.call(plugin.id, TURN_CONTEXT_OPERATION, { ...input })).then(
				value => typeof value === "string" && value.trim()
					? `[Background from the ${plugin.manifest?.name ?? plugin.id} plugin, for you only: the learner did not write it and cannot see it.]\n${value.trim().slice(0, TURN_CONTEXT_MAX_CHARS)}`
					: undefined,
				() => undefined,
			),
			late,
		])));
		return notes.filter((note): note is string => note !== undefined).join("\n\n") || undefined;
	} finally { clearTimeout(timer); }
}
