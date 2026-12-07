/**
 * FORK EXTENSION (not part of the upstream plugin API): a plugin's note for Live Voice.
 *
 * When a Live Voice session starts, every active plugin whose backend registered an operation
 * named `liveContext` is asked for one short note on the lesson. Input: `{ chatId }`. Answer:
 * `{ text: string }`, or nothing. The notes of all plugins are joined and put in the context
 * the live model starts with (live/protocol.ts gives them a small budget of their own).
 *
 * A plugin without the operation, one that fails, one that answers something else and one
 * slower than the limit all add nothing: starting a call never waits on, or breaks because
 * of, a plugin's note.
 */
import type { PluginInfo } from "../core/plugins.ts";

export const LIVE_CONTEXT_OPERATION = "liveContext";
/** A learner waits for the call to connect, so this is short. */
const LIVE_CONTEXT_TIMEOUT_MS = 2000;
/** One plugin's note. The live model takes about 500 tokens of context in all. */
const LIVE_CONTEXT_MAX_CHARS = 600;

export interface LiveContextInput {
	chatId: string;
}
interface LiveContextHost {
	list(): Pick<PluginInfo, "id" | "enabled" | "status">[];
	call(id: string, operation: string, input?: unknown): Promise<unknown>;
}

export async function gatherLiveContext(host: LiveContextHost, input: LiveContextInput, timeoutMs = LIVE_CONTEXT_TIMEOUT_MS): Promise<string | undefined> {
	const { promise: late, resolve: expire } = Promise.withResolvers<undefined>();
	const timer = setTimeout(expire, timeoutMs);
	try {
		const notes = await Promise.all(host.list().filter(plugin => plugin.enabled && plugin.status === "active").map(plugin => Promise.race([
			// The call is made inside the chain so that a synchronous refusal is ignored like any other.
			Promise.resolve().then(() => host.call(plugin.id, LIVE_CONTEXT_OPERATION, { ...input })).then(
				value => {
					const text = (value as { text?: unknown } | null | undefined)?.text;
					return typeof text === "string" && text.trim() ? text.trim().slice(0, LIVE_CONTEXT_MAX_CHARS) : undefined;
				},
				() => undefined,
			),
			late,
		])));
		return notes.filter((note): note is string => note !== undefined).join("\n") || undefined;
	} finally { clearTimeout(timer); }
}
