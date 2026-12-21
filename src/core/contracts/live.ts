/** Browser-safe contracts for Live Voice: one GPT Live call beside a lesson. */

/** What the voice asked the lesson to put on screen, kept until a turn can take it.
 * `user` and `assistant` bookmark the voice turns that led to it. */
export interface LiveRequest {
	id: string;
	request: string;
	user: number;
	assistant: number;
}
/** The newest voice turns the lesson's tutor has been told about. */
export type LiveSeen = Pick<LiveRequest, "user" | "assistant">;

export const LIVE_VOICES = [
	{ value: "harema", label: "Harema (Japanese)" },
	{ value: "shida", label: "Shida (Japanese)" },
	{ value: "marin", label: "Marin" },
	{ value: "cedar", label: "Cedar" },
] as const;
export type LiveVoiceId = (typeof LIVE_VOICES)[number]["value"];
export const DEFAULT_LIVE_VOICE: LiveVoiceId = "harema";

export function isLiveVoice(value: unknown): value is LiveVoiceId {
	return LIVE_VOICES.some((voice) => voice.value === value);
}

/** `held`: the call stays open but neither listens nor speaks while the page plays or records audio. */
export type LivePhase = "idle" | "connecting" | "listening" | "paused" | "held" | "working" | "speaking" | "muted" | "error";

export interface LiveTranscriptEntry {
	role: "user" | "assistant";
	turn: number;
	text: string;
	final: boolean;
}

/** Of a whole lesson: some hours of talk. */
export const MAX_LIVE_TRANSCRIPT_ENTRIES = 1000;

/** Upsert one spoken transcript entry keyed by `(role, turn)` so streaming
 *  deltas update the active bubble in place instead of duplicating rows. */
export function upsertLiveTranscript(
	history: readonly LiveTranscriptEntry[],
	entry: LiveTranscriptEntry,
	maxEntries: number = MAX_LIVE_TRANSCRIPT_ENTRIES,
): LiveTranscriptEntry[] {
	const idx = history.findIndex((item) => item.role === entry.role && item.turn === entry.turn);
	if (idx >= 0) {
		const existing = history[idx]!;
		if (existing.text === entry.text && existing.final === entry.final) {
			return [...history];
		}
		const next = [...history];
		next[idx] = entry;
		return next;
	}
	const next = [...history, entry];
	return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
}

/** Validate and cap a persisted or wire-received transcript array. */
export function sanitizeLiveTranscript(
	raw: unknown,
	options: { markFinal?: boolean; maxEntries?: number } = {},
): LiveTranscriptEntry[] {
	if (!Array.isArray(raw)) return [];
	const maxEntries = options.maxEntries ?? MAX_LIVE_TRANSCRIPT_ENTRIES;
	let out: LiveTranscriptEntry[] = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null) continue;
		const candidate = item as Record<string, unknown>;
		if (candidate.role !== "user" && candidate.role !== "assistant") continue;
		if (typeof candidate.turn !== "number" || !Number.isInteger(candidate.turn) || candidate.turn < 1) continue;
		if (typeof candidate.text !== "string") continue;
		const text = candidate.text.trim();
		if (!text) continue;
		const final = options.markFinal ? true : Boolean(candidate.final);
		out = upsertLiveTranscript(out, { role: candidate.role, turn: candidate.turn, text, final }, maxEntries);
	}
	return out;
}

export interface LiveAvailability {
	available: boolean;
	voices: typeof LIVE_VOICES;
	defaultVoice: LiveVoiceId;
}

export type LiveClientEvent =
	| { type: "phase"; phase: LivePhase }
	| { type: "transcript"; entry: LiveTranscriptEntry }
	| { type: "error"; message: string }
	/** `quiet`: nobody used the call for a while, so it was closed. */
	| { type: "ended"; error?: string; quiet?: true };
