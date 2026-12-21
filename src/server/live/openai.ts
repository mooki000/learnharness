import type { LiveVoiceId } from "../../core/contracts/live.ts";
import type { LiveWireEvent } from "./protocol.ts";

const MODEL = "gpt-live-1.2";
export const OPENAI_LIVE_URL = "https://api.openai.com/v1/live/sessions";

export function openAISession(sdp: string, instructions: string, voice: LiveVoiceId) {
	return {
		session: {
			model: MODEL, instructions, store: false,
			audio: { output: { voice } },
			delegation: { type: "client" },
			// The browser owns only the media. Only our sideband can steer the tutor,
			// receive private instructions or deliver a delegation result.
			client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } },
		},
		transport: { type: "webrtc", sdp },
	};
}

export function openAIAnswer(body: unknown) {
	const { session, transport } = body as { session?: { id?: string; model?: string }; transport?: { type?: string; sdp?: string } } ?? {};
	if ((session?.model !== undefined && session.model !== MODEL) || typeof session?.id !== "string" || !/^[\w-]{1,256}$/.test(session.id) ||
		transport?.type !== "webrtc" || typeof transport.sdp !== "string" || !transport.sdp.startsWith("v=0")) return;
	return { answer: transport.sdp, id: session.id };
}

export type LiveFragment = {
	type: "speech.delta"; role: "user" | "assistant"; delta: string; start: number; end: number;
};

/** The public Live API uses deltas, not Codex turn.done events. The sideband also
 * receives reflected audio. Never route that audio (or provider error bodies) to chat. */
export function parseOpenAIEvent(raw: string): LiveWireEvent | null {
	let e;
	try { e = JSON.parse(raw); } catch { return null; }
	switch (e?.type) {
		case "session.started":
			return e.session?.model === MODEL ? null : { type: "error", message: "Unexpected GPT Live model." };
		case "session.input_transcript.delta":
		case "session.output_transcript.delta":
			if (typeof e.delta !== "string" || !e.delta || !Number.isFinite(e.start_ms) || !Number.isFinite(e.end_ms)) return null;
			return { type: "speech.delta", role: e.type === "session.input_transcript.delta" ? "user" : "assistant", delta: e.delta, start: e.start_ms, end: e.end_ms };
		case "session.delegation.created":
			if (e.delegation?.target !== "client" || typeof e.delegation.id !== "string" || !e.delegation.id || !Number.isFinite(e.offset_ms)) return null;
			return { type: "speech.request", id: e.delegation.id, offset: e.offset_ms };
		case "session.input_audio.muted": return { type: "input_audio.paused" };
		case "session.input_audio.unmuted": return { type: "input_audio.resumed" };
		case "session.closed": return { type: "session.closed", reason: e.reason };
		case "error": return { type: "error", message: "GPT Live rejected a voice request." };
		default: return null;
	}
}

// Public API delegations identify an instant on the media timeline, not an
// utterance. Wait briefly for late words; never reuse a previous request or
// feed the model's own response back into the lesson as the learner's words.
const GAP_MS = 2400;
export class LiveDialogue {
	private readonly lines = { user: { text: "", end: 0 }, assistant: { text: "", end: 0 } };
	private readonly seen = new Set<string>();
	private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
	private input: LiveFragment[] = [];
	private consumed = -1;
	constructor(
		private caption: (role: LiveFragment["role"], text: string, fresh: boolean) => void,
		private delegate: (id: string, text: string) => void,
	) {}

	fragment(part: LiveFragment) {
		const line = this.lines[part.role];
		const fresh = !line.text || part.start - line.end > GAP_MS ||
			(part.role === "user" && line.end <= this.consumed && part.start > this.consumed);
		line.text = fresh ? part.delta : line.text + part.delta;
		line.end = part.end;
		this.caption(part.role, line.text, fresh);
		if (part.role === "user" && part.start > this.consumed) {
			if (this.pending.size === 0 && fresh) this.input = [];
			this.input.push(part);
		}
	}

	request(id: string, offset: number) {
		if (this.seen.has(id)) return;
		this.seen.add(id);
		const timer = setTimeout(() => {
			this.pending.delete(id);
			const cut = this.input.findIndex(part => part.start > offset);
			const heard = this.input.splice(0, cut < 0 ? this.input.length : cut);
			this.consumed = Math.max(this.consumed, offset);
			let at = heard.length - 1;
			while (at > 0 && heard[at]!.start - heard[at - 1]!.end <= GAP_MS) at--;
			const last = heard.at(-1);
			this.delegate(id, last && offset - last.end < 8000 ? heard.slice(at).map(p => p.delta).join("").trim() : "");
		}, 650);
		timer.unref?.();
		this.pending.set(id, timer);
	}

	clear() {
		for (const timer of this.pending.values()) clearTimeout(timer);
		this.pending.clear();
		this.consumed = Math.max(this.consumed, this.lines.user.end);
		this.input = [];
		this.lines.user.text = this.lines.assistant.text = "";
	}
}
