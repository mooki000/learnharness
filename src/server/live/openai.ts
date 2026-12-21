/** GPT Live over the public OpenAI API: what we send to open a call and what we read back. */
import type { LiveVoiceId } from "../../core/contracts/live.ts";

const MODEL = "gpt-live-1.2";
export const LIVE_SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
export const LIVE_NOT_CONNECTED = "Live Voice needs an OpenAI API key in Settings → Providers.";

export function sessionRequest(sdp: string, instructions: string, voice: LiveVoiceId) {
	return {
		session: {
			model: MODEL, instructions, store: false,
			audio: { output: { voice } },
			// A learner stops to think in the middle of a sentence.
			speech_eagerness: "low",
			delegation: { type: "client" },
			// The browser owns only the media. Only our sideband can steer the tutor,
			// receive private instructions or deliver a delegation result.
			client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } },
		},
		transport: { type: "webrtc", sdp },
	};
}

export function sessionAnswer(body: unknown) {
	const { session, transport } = body as { session?: { id?: string; model?: string }; transport?: { type?: string; sdp?: string } } ?? {};
	if ((session?.model !== undefined && session.model !== MODEL) || typeof session?.id !== "string" || !/^[\w-]{1,256}$/.test(session.id) ||
		transport?.type !== "webrtc" || typeof transport.sdp !== "string" || !transport.sdp.startsWith("v=0")) return;
	return { answer: transport.sdp, id: session.id };
}

type Speech = { type: "speech"; role: "user" | "assistant"; delta: string; start: number; end: number };
export type LiveWireEvent =
	| { type: "started" }
	| Speech
	| { type: "delegation"; id: string; offset: number }
	| { type: "muted" | "unmuted" }
	| { type: "closed"; reason?: string }
	| { type: "refused"; code: string }
	| { type: "error"; message: string };

/** The sideband also receives reflected audio. Never pass on that audio or a provider's error text. */
export function parseEvent(raw: string): LiveWireEvent | null {
	let e;
	try { e = JSON.parse(raw); } catch { return null; }
	switch (e?.type) {
		case "session.started":
			return e.session?.model === MODEL ? null : { type: "error", message: "Unexpected GPT Live model." };
		case "session.input_transcript.delta":
		case "session.output_transcript.delta":
			if (typeof e.delta !== "string" || !e.delta || !Number.isFinite(e.start_ms) || !Number.isFinite(e.end_ms)) return null;
			return { type: "speech", role: e.type === "session.input_transcript.delta" ? "user" : "assistant", delta: e.delta, start: e.start_ms, end: e.end_ms };
		case "session.delegation.created":
			if (e.delegation?.target !== "client" || typeof e.delegation.id !== "string" || !e.delegation.id || !Number.isFinite(e.offset_ms)) return null;
			return { type: "delegation", id: e.delegation.id, offset: e.offset_ms };
		case "session.input_audio.muted": return { type: "muted" };
		case "session.input_audio.unmuted": return { type: "unmuted" };
		case "session.closed": return { type: "closed", reason: typeof e.reason === "string" ? e.reason : undefined };
		// A refused command or a moderated sentence; the call goes on. A call that ends says so.
		case "error": return { type: "refused", code: typeof e.error?.code === "string" ? e.error.code : "unknown" };
		default: return null;
	}
}

// The API reports speech as timed fragments and a delegation as an instant on the same
// timeline, without words. Put fragments together into turns, and wait briefly for the
// last words before handing a moment over.
const GAP_MS = 2400, OVERLAP_MS = 500, LATE_WORDS_MS = 650;
export class LiveDialogue {
	private readonly lines = { user: { text: "", end: 0 }, assistant: { text: "", end: 0 } };
	private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
	constructor(
		private caption: (role: Speech["role"], text: string, fresh: boolean) => void,
		private delegate: (id: string) => void,
	) {}

	fragment({ role, delta, start, end }: Speech) {
		const line = this.lines[role];
		// The other side's turn in between also starts a new one: "yes" after a question is its own
		// line. A last word that the other side already talks over is not.
		const other = this.lines[role === "user" ? "assistant" : "user"], gap = start - line.end;
		const fresh = !line.text || gap > GAP_MS || (gap > OVERLAP_MS && other.end > line.end);
		line.text = fresh ? delta : line.text + delta;
		line.end = end;
		this.caption(role, line.text, fresh);
	}

	request(id: string) {
		if (this.pending.has(id)) return;
		const timer = setTimeout(() => { this.pending.delete(id); this.delegate(id); }, LATE_WORDS_MS);
		timer.unref?.();
		this.pending.set(id, timer);
	}

	clear() {
		for (const timer of this.pending.values()) clearTimeout(timer);
		this.pending.clear();
		this.lines.user = { text: "", end: 0 };
		this.lines.assistant = { text: "", end: 0 };
	}
}

/** The service takes about 500 tokens in one update. A safe upper estimate: kana and kanji
 * cost more than a token each, Latin letters about a quarter. */
export const UPDATE_MAX_TOKENS = 465;
const cost = (cp: number) => (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x20 ? 0.25 : cp <= 0x7f ? 0.85 : 1.25;
export function fitUpdate(text: string, max = UPDATE_MAX_TOKENS): string {
	const clean = text.replace(/\s+/g, " ").trim();
	let used = 0, out = "";
	for (const ch of clean) {
		used += cost(ch.codePointAt(0)!);
		if (used > max - 2) return `${out.trimEnd()}…`;
		out += ch;
	}
	return out;
}
