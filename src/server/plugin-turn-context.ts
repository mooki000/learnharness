/**
 * FORK EXTENSION (not part of the upstream plugin API): per-message plugin background.
 *
 * Before a normal learner message goes to the model, every active plugin whose backend
 * registered an operation named `turnContext` is asked for background on that message.
 * The answer is stored on the user message as `lhContext` (app-only, never shown to the
 * learner) and reaches the model as an extra text block of that message at the one wire
 * seam (toLlmMessages).
 *
 * It is asked once, when the message is sent. Retries and later turns reuse the stored
 * text, so what the provider has cached keeps matching. It is deliberately not asked for
 * answers to open questions, steers, retries or continuations.
 *
 * A plugin without the operation, one that fails, and one slower than the limit all add
 * nothing: a lesson never waits on, or breaks because of, a plugin's background.
 */
import type { PluginAgentKind, PluginInfo } from "../core/plugins.ts";

export const TURN_CONTEXT_OPERATION = "turnContext";
const TURN_CONTEXT_TIMEOUT_MS = 3000;
const TURN_CONTEXT_MAX_CHARS = 4000;

export interface TurnContextInput {
	chatId: string;
	agent: PluginAgentKind;
	/** The learner's message as typed. */
	text: string;
}
interface TurnContextHost {
	list(): Pick<PluginInfo, "id" | "manifest" | "enabled" | "status">[];
	call(id: string, operation: string, input?: unknown): Promise<unknown>;
}

export async function gatherTurnContext(host: TurnContextHost, input: TurnContextInput, timeoutMs = TURN_CONTEXT_TIMEOUT_MS): Promise<string | undefined> {
	if (!input.text.trim()) return undefined;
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
