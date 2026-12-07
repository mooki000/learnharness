/**
 * FORK: one spoken answer, written down.
 *
 * A short live call with no lesson and no reply: the learner's microphone goes to the live
 * model over WebRTC (as in Live Voice), and this module keeps only the text the call writes
 * down for what the learner said. A plugin's question card uses it to accept a spoken answer
 * and compare its words with the accepted sentences. Nothing is said about how it sounded:
 * the model's transcript is reliable for words and not for pronunciation.
 *
 * A caller may give the call one written line of context, for example to have the speech
 * written in kana exactly as pronounced; measured on clips with known slips, that made the
 * text more faithful than no context at all. Instructions in a call's opening request do
 * not reach the model, so the context is sent once the call is up. The model then says a
 * word of acknowledgement, and the learner must not speak before that is over: the call is
 * "preparing" until then. Whatever the model says is ignored, and the call is closed as soon
 * as the learner stops.
 */
import { randomUUID } from "node:crypto";
import { DEFAULT_LIVE_VOICE } from "../../core/contracts/live.ts";
import { nativeSubscriptionModels, refreshSubscriptionModels, subscriptionLease, subscriptionScope } from "../../agent/subscription-bridge.ts";
import { buildSessionContextAppend, extractAccountIdFromJwt, type LiveWireEvent } from "./protocol.ts";
import { LiveSignalingError, LiveTransport, resolveLiveEndpointConfig, type CodexLiveAuth, type LiveEndpointConfig, type LiveTransportOptions } from "./transport.ts";

/** Two learners' worth; a call is seconds long. */
const MAX_ACTIVE = 2;
const MAX_CALL_MS = 60_000;
/** After the learner stops: how long to wait for the model to finish writing a stretch of speech down. */
const SETTLE_MS = 2_000;
/** After the learner stops with nothing reported yet: how long to wait for the model's first sign of
 *  speech. It reports a short sentence only after it was said (about half a second in the trial). */
const FIRST_SIGN_MS = 1_500;
/** A finished call's text stays readable this long, for a client that asks once more. */
const RETAIN_MS = 60_000;
const MAX_SDP_CHARS = 64_000;
/** The live service takes about 500 tokens of context. */
const MAX_CONTEXT_CHARS = 1_500;
/** How long to wait for the model's acknowledgement of the context before listening anyway. */
const READY_MS = 5_000;

export class UtteranceError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "UtteranceError";
		this.status = status;
		this.code = code;
	}
}

export interface UtteranceState {
	/** "preparing": the model is acknowledging its context; the learner speaks from "listening" on. */
	status: "connecting" | "preparing" | "listening" | "ended";
	/** Speech the model has finished writing down. */
	transcript: string;
	/** Words of a stretch of speech that is still going on. */
	partial: string;
	/** A stretch of speech is going on, whether or not a word of it has been written down yet. */
	speaking: boolean;
	error?: string;
}

export interface UtteranceDeps {
	getEndpoint: () => LiveEndpointConfig | undefined;
	leaseCodexAuth: () => Promise<CodexLiveAuth>;
	createTransport: (options: LiveTransportOptions) => Pick<LiveTransport, "connect" | "send" | "close" | "sdpAnswer">;
	maxCallMs?: number;
	settleMs?: number;
	firstSignMs?: number;
	retainMs?: number;
	readyMs?: number;
}

export interface UtteranceManager {
	start(params: { sdpOffer: string; context?: string }): Promise<{ id: string; sdpAnswer: string }>;
	state(id: string): UtteranceState | null;
	/** Ends the call and returns what was said. Null for an unknown call. */
	stop(id: string): Promise<UtteranceState | null>;
}

interface Call {
	id: string;
	started: boolean;
	/** The context was sent and the model has not acknowledged it yet. */
	preparing: boolean;
	ended: boolean;
	error?: string;
	turns: string[];
	words: string[];
	speaking: boolean;
	transport?: Pick<LiveTransport, "connect" | "send" | "close" | "sdpAnswer">;
	abort: AbortController;
	limit?: ReturnType<typeof setTimeout>;
	ready?: ReturnType<typeof setTimeout>;
	/** Run after every event and at the end: whoever waits for something checks again. */
	onChange: Set<() => void>;
}

export function createUtteranceManager(deps: UtteranceDeps): UtteranceManager {
	const calls = new Map<string, Call>();
	const maxCallMs = deps.maxCallMs ?? MAX_CALL_MS;
	const settleMs = deps.settleMs ?? SETTLE_MS;
	const firstSignMs = deps.firstSignMs ?? FIRST_SIGN_MS;
	const retainMs = deps.retainMs ?? RETAIN_MS;
	const readyMs = deps.readyMs ?? READY_MS;

	const stateOf = (call: Call): UtteranceState => ({
		status: call.ended ? "ended" : !call.started ? "connecting" : call.preparing ? "preparing" : "listening",
		// A stretch the model never finished still counts: its words were heard.
		transcript: call.ended ? [...call.turns, call.words.join("")].join("") : call.turns.join(""),
		partial: call.ended ? "" : call.words.join(""),
		speaking: !call.ended && call.speaking,
		...(call.error ? { error: call.error } : {}),
	});

	const end = async (call: Call, error?: string) => {
		if (call.ended) return;
		call.ended = true;
		if (error) call.error = error;
		clearTimeout(call.limit);
		clearTimeout(call.ready);
		for (const check of [...call.onChange]) check();
		call.abort.abort();
		await call.transport?.close().catch(() => {});
		const forget = setTimeout(() => { calls.delete(call.id); }, retainMs);
		forget.unref?.();
	};

	const onEvent = (call: Call, event: LiveWireEvent) => {
		if (call.ended) return;
		switch (event.type) {
			case "session.started":
				call.started = true;
				break;
			case "input_transcript.added":
				// The page keeps the microphone closed until the call listens; anything before is noise.
				if (call.preparing) break;
				call.words.push(event.item.text);
				call.speaking = true;
				break;
			case "turn.created":
				if (event.turn.role === "user" && !call.preparing) call.speaking = true;
				break;
			case "turn.done":
				if (event.turn.role !== "user") {
					// The model's first words acknowledge the context. Nothing else it says matters.
					if (call.preparing) { call.preparing = false; clearTimeout(call.ready); }
					break;
				}
				if (call.preparing) break;
				call.turns.push(event.turn.transcript || call.words.join(""));
				call.words = [];
				call.speaking = false;
				break;
			case "error":
				void end(call, event.message);
				break;
			default:
				break;
		}
		for (const check of [...call.onChange]) check();
	};

	/** Resolves once `holds()` is true, the call has ended, or `ms` have passed. */
	const waitFor = (call: Call, holds: () => boolean, ms: number) => new Promise<void>((resolve) => {
		if (holds() || call.ended) { resolve(); return; }
		const check = () => { if (holds() || call.ended) finish(); };
		const finish = () => { clearTimeout(timer); call.onChange.delete(check); resolve(); };
		const timer = setTimeout(finish, ms);
		timer.unref?.();
		call.onChange.add(check);
	});

	async function start(params: { sdpOffer: string; context?: string }): Promise<{ id: string; sdpAnswer: string }> {
		if (typeof params.sdpOffer !== "string" || !params.sdpOffer.trim() || params.sdpOffer.length > MAX_SDP_CHARS) {
			throw new UtteranceError(400, "bad_request", "sdpOffer is required");
		}
		const context = typeof params.context === "string" ? params.context.trim() : "";
		if (context.length > MAX_CONTEXT_CHARS) throw new UtteranceError(400, "bad_request", `context: at most ${MAX_CONTEXT_CHARS} characters`);
		if ([...calls.values()].filter((call) => !call.ended).length >= MAX_ACTIVE) {
			throw new UtteranceError(429, "busy", "Another recording is still open. Try again in a moment.");
		}
		let endpoint: LiveEndpointConfig | undefined;
		try { endpoint = deps.getEndpoint(); } catch { endpoint = undefined; }
		const call: Call = { id: randomUUID(), started: false, preparing: context.length > 0, ended: false, turns: [], words: [], speaking: false, abort: new AbortController(), onChange: new Set() };
		calls.set(call.id, call);
		call.transport = deps.createTransport({
			sessionId: `utterance-${call.id}`,
			sdpOffer: params.sdpOffer,
			instructions: "",
			voice: DEFAULT_LIVE_VOICE,
			endpoint,
			getCodexAuth: endpoint ? undefined : () => deps.leaseCodexAuth(),
			signal: call.abort.signal,
			onEvent: (event) => onEvent(call, event),
		});
		try {
			await call.transport.connect();
			if (context) {
				await call.transport.send(buildSessionContextAppend(context));
				call.ready = setTimeout(() => { call.preparing = false; }, readyMs);
				call.ready.unref?.();
			}
		} catch (error) {
			await end(call);
			calls.delete(call.id);
			if (error instanceof UtteranceError) throw error;
			if (error instanceof LiveSignalingError) throw new UtteranceError(502, "signaling_failed", error.message);
			throw new UtteranceError(502, "connect_failed", error instanceof Error ? error.message : "The recording could not be started.");
		}
		const sdpAnswer = call.transport.sdpAnswer;
		if (!sdpAnswer) {
			await end(call);
			calls.delete(call.id);
			throw new UtteranceError(502, "missing_answer", "The live service returned no answer.");
		}
		// The service may already have ended the call while it was being set up.
		if (!call.ended) {
			call.limit = setTimeout(() => { void end(call); }, maxCallMs);
			call.limit.unref?.();
		}
		return { id: call.id, sdpAnswer };
	}

	function state(id: string): UtteranceState | null {
		const call = calls.get(id);
		return call ? stateOf(call) : null;
	}

	async function stop(id: string): Promise<UtteranceState | null> {
		const call = calls.get(id);
		if (!call) return null;
		// The model reports speech a moment after it was said. A learner who stops right after a short
		// sentence must not lose it, so a call that has reported nothing yet gets a moment to do so.
		if (call.started && !call.preparing) await waitFor(call, () => call.speaking || call.turns.length > 0 || call.words.length > 0, firstSignMs);
		// The learner has stopped, but the model may still be writing the last stretch down.
		await waitFor(call, () => !call.speaking, settleMs);
		await end(call);
		return stateOf(call);
	}

	return { start, state, stop };
}

const REGISTRY_KEY = Symbol.for("lh.live.utteranceManager");

function defaultDeps(): UtteranceDeps {
	return {
		getEndpoint: () => resolveLiveEndpointConfig(),
		leaseCodexAuth: async () => {
			await refreshSubscriptionModels();
			const model = nativeSubscriptionModels().find((m) => m.provider === "openai-codex-subscription");
			if (!model) throw new UtteranceError(503, "not_connected", "OpenAI Codex connection is unavailable. Reconnect in Providers.");
			const auth = await subscriptionLease(subscriptionScope("openai-codex", model.id), false);
			if (!auth.apiKey) throw new UtteranceError(503, "not_connected", "OpenAI Codex authorization could not be leased. Reconnect in Providers.");
			return { accessToken: auth.apiKey, accountId: extractAccountIdFromJwt(auth.apiKey) };
		},
		createTransport: (options) => new LiveTransport(options),
	};
}

export function utteranceManager(): UtteranceManager {
	const g = globalThis as typeof globalThis & { [REGISTRY_KEY]?: UtteranceManager };
	return (g[REGISTRY_KEY] ??= createUtteranceManager(defaultDeps()));
}

const refused = (error: unknown): Response => {
	if (error instanceof UtteranceError) {
		if (error.status >= 500) console.error(`[live] utterance failed (${error.status}, ${error.code}): ${error.message}`);
		return Response.json({ error: error.message, code: error.code }, { status: error.status });
	}
	console.error(`[live] utterance failed (500, unexpected): ${error instanceof Error ? error.message : String(error)}`);
	return Response.json({ error: "The recording failed." }, { status: 500 });
};

/** POST { sdpOffer, context? } → { id, sdpAnswer }. */
export async function handleUtteranceStartRequest(request: Request, manager: UtteranceManager = utteranceManager()): Promise<Response> {
	let body: { sdpOffer?: unknown; context?: unknown };
	try {
		body = (await request.json()) as { sdpOffer?: unknown; context?: unknown };
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	try {
		return Response.json(await manager.start({
			sdpOffer: typeof body?.sdpOffer === "string" ? body.sdpOffer : "",
			...(typeof body?.context === "string" ? { context: body.context } : {}),
		}));
	} catch (error) {
		return refused(error);
	}
}

/** GET ?id= → what has been heard so far. */
export function handleUtteranceStateRequest(request: Request, manager: UtteranceManager = utteranceManager()): Response {
	const state = manager.state(new URL(request.url).searchParams.get("id")?.trim() ?? "");
	return state ? Response.json(state, { headers: { "Cache-Control": "no-store" } }) : Response.json({ error: "Recording not found" }, { status: 404 });
}

/** DELETE ?id= → ends the call and returns what was said. */
export async function handleUtteranceStopRequest(request: Request, manager: UtteranceManager = utteranceManager()): Promise<Response> {
	try {
		const state = await manager.stop(new URL(request.url).searchParams.get("id")?.trim() ?? "");
		return state ? Response.json(state, { headers: { "Cache-Control": "no-store" } }) : Response.json({ error: "Recording not found" }, { status: 404 });
	} catch (error) {
		return refused(error);
	}
}
