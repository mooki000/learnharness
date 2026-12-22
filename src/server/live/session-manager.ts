import { randomUUID } from "node:crypto";
import type { ChatRecord } from "../../core/contracts.ts";
import {
	DEFAULT_LIVE_VOICE, isLiveVoice, LIVE_VOICES, sanitizeLiveTranscript, upsertLiveTranscript,
	type LiveAvailability, type LiveClientEvent, type LivePhase, type LiveTranscriptEntry, type LiveVoiceId,
} from "../../core/contracts/live.ts";
import { emit, subscribe as onServerEvent } from "../../core/events.ts";
import { newestVoiceTurns } from "../../core/live-note.ts";
import { handleChatInput } from "../chat-handler.ts";
import { keyValue } from "../keys.ts";
import { gatherLiveContext, livePluginNote, tellPluginsCallEnded, type LiveContextInput } from "../plugin-live-context.ts";
import { getPluginHost } from "../plugins.ts";
import { effectiveSettings, stores } from "../stores.ts";
import { decide, type LiveDecision } from "./helper.ts";
import { liveInstructions } from "./instructions.ts";
import { fitUpdate, GAP_MS, LIVE_NOT_CONNECTED, LiveDialogue, type LiveWireEvent } from "./openai.ts";
import { answerOnItsWay, setOnCall } from "./presence.ts";
import { cancelRequest, openCardOf, requestExercise, watchRequests, type RequestOutcome } from "./requests.ts";
import { extractAnswer, extractLiveSessionContext, extractTurnSpokenSummary, resolveSpokenInput } from "./speech-extract.ts";
import { LiveSignalingError, LiveTransport, type LiveCall, type LiveTransportOptions } from "./transport.ts";

const DETACH_GRACE_MS = 3_500, FIRST_ATTACH_MS = 10_000, HEARTBEAT_MS = 15_000;
/** A forgotten call costs money by the minute. */
const QUIET_END_MS = 10 * 60_000;
/** Longer than any answer the learner would still wait for. */
const HELPER_MS = 45_000;

export class LiveSessionError extends Error {
	constructor(readonly status: number, readonly code: string, message: string) {
		super(message);
		this.name = "LiveSessionError";
	}
}

export interface LiveSessionDeps {
	getChat: (chatId: string) => ChatRecord | null;
	saveTranscript: (chatId: string, entries: LiveTranscriptEntry[]) => void;
	apiKey: () => string | undefined;
	wishes: () => string | undefined;
	/** The plugins' notes on the learner, asked once when a call starts. */
	notes: (input: LiveContextInput) => Promise<string | undefined>;
	decide: (record: ChatRecord, call: readonly LiveTranscriptEntry[], open: string | undefined, signal: AbortSignal) => Promise<LiveDecision>;
	/** `card`: what was open when the learner spoke. Only that one is ever answered or set aside for them. */
	exercise: (chatId: string, request: string, when: "now" | "next", card: string | undefined) => Promise<RequestOutcome>;
	/** Submits a spoken choice. `unclear`: it names none of the options. `late`: that card is answered already. */
	answer: (chatId: string, text: string, card: string | undefined) => Promise<"taken" | "unclear" | "late">;
	/** The call is over; these are its turns. */
	ended: (chatId: string, turns: LiveTranscriptEntry[]) => void;
	onServerEvent: typeof onServerEvent;
	createTransport: (options: LiveTransportOptions) => LiveCall;
	detachGraceMs?: number;
	quietEndMs?: number;
}

interface Session {
	id: string;
	chatId: string;
	voice: LiveVoiceId;
	phase: LivePhase;
	/** The learner paused the call. */
	paused: boolean;
	/** The page plays or records audio of its own. */
	held: boolean;
	ended?: { error?: string; quiet?: true };
	closing?: Promise<void>;
	call: LiveCall;
	dialogue: LiveDialogue;
	abort: AbortController;
	turn: { user: number; assistant: number };
	history: LiveTranscriptEntry[];
	/** Turns up to here belong to earlier calls. */
	before: { user: number; assistant: number };
	/** The learner's wishes, dealt with one after the other: a later one never drops an earlier one. */
	wishes: { open: number; done: Promise<void> };
	/** Messages of the lesson the voice already knows about. */
	known: number;
	/** Replies kept back while the call is held or paused. */
	outbox: object[];
	/** The lesson's news kept back meanwhile: only the latest, because it says what is on screen now. */
	news?: object;
	silence: Partial<Record<"user" | "assistant", ReturnType<typeof setTimeout>>>;
	listeners: Set<(event: LiveClientEvent) => void>;
	detach?: ReturnType<typeof setTimeout>;
	quiet?: ReturnType<typeof setTimeout>;
	unsubscribe?: () => void;
}

export function createLiveSessionManager(deps: LiveSessionDeps) {
	const sessions = new Map<string, Session>();
	/** Calls that are hanging up. The next one in the same lesson goes on from their last words. */
	const leaving = new Map<string, Promise<void>>();
	const grace = deps.detachGraceMs ?? DETACH_GRACE_MS, quietMs = deps.quietEndMs ?? QUIET_END_MS;

	const send = (session: Session, event: LiveClientEvent) => { for (const listener of [...session.listeners]) listener(event); };
	const rest = (session: Session): LivePhase => session.paused ? "paused" : session.held ? "held" : session.wishes.open ? "working" : "listening";
	const showPhase = (session: Session, phase = rest(session)) => {
		if (session.phase === phase) return;
		session.phase = phase;
		send(session, { type: "phase", phase });
	};
	const inUse = (session: Session) => {
		clearTimeout(session.quiet);
		session.quiet = setTimeout(() => { void end(session, { quiet: true }); }, quietMs);
		session.quiet.unref?.();
	};

	/** `speak`: something to say aloud, in the voice's own words. Otherwise it is only told. */
	const updateOf = (text: string, speak: boolean, delegation: string | null = null) =>
		({ type: speak ? "session.commentary.append" : "session.thinking.append", delegation_id: delegation, content: fitUpdate(text) });
	function tell(session: Session, delegation: string, text: string, speak: boolean) {
		const update = updateOf(text, speak, delegation);
		if (session.held || session.paused) session.outbox.push(update);
		else session.call.send(update);
	}

	function caption(session: Session, role: "user" | "assistant", text: string, fresh: boolean) {
		if (fresh) {
			finishTurn(session, role);
			session.turn[role]++;
		}
		const entry: LiveTranscriptEntry = { role, turn: session.turn[role], text: text.trim(), final: false };
		if (!entry.text) return;
		session.history = upsertLiveTranscript(session.history, entry);
		send(session, { type: "transcript", entry });
		clearTimeout(session.silence[role]);
		session.silence[role] = setTimeout(() => finishTurn(session, role), GAP_MS);
		session.silence[role].unref?.();
	}
	/** A turn is over, and saved, once its speaker has been silent for a moment, begins a new one or hangs up. */
	function finishTurn(session: Session, role: "user" | "assistant") {
		const open = session.history.find((entry) => entry.role === role && entry.turn === session.turn[role] && !entry.final);
		if (!open) return;
		const entry = { ...open, final: true };
		session.history = upsertLiveTranscript(session.history, entry);
		deps.saveTranscript(session.chatId, session.history);
		send(session, { type: "transcript", entry });
	}

	/** The voice turned to the lesson. What was promised aloud is kept even when the learner hangs up first. */
	function delegated(session: Session, id: string) {
		session.wishes.open++;
		if (!session.ended) { showPhase(session); inUse(session); }
		session.wishes.done = session.wishes.done.then(async () => {
			try { await carryOut(session, id); }
			catch (error) {
				console.warn(`[live] delegation failed (${session.chatId}): ${error instanceof Error ? error.message : String(error)}`);
				tell(session, id, "The lesson could not do that just now. Tell the learner briefly and go on talking.", true);
			}
			session.wishes.open--;
			if (!session.ended) showPhase(session);
		});
	}
	async function carryOut(session: Session, id: string) {
		const record = deps.getChat(session.chatId);
		if (!record) throw new Error("This lesson is gone.");
		const card = openCardOf(record.messages);
		const decision = await deps.decide(record, session.history, extractLiveSessionContext(record).activePrompt, AbortSignal.timeout(HELPER_MS));
		switch (decision.action) {
			case "ignore":
				tell(session, id, "That was not meant for you. Say nothing.", false);
				break;
			case "reply":
				tell(session, id, decision.say || "I didn't catch that. Could you say it again?", true);
				break;
			case "answer": {
				const result = await deps.answer(session.chatId, decision.answer, card);
				if (result === "unclear") tell(session, id, "That names none of the options. Ask which one they mean, or let them answer on screen.", true);
				else tell(session, id, result === "taken" ? "Their answer is in. The lesson looks at it now." : "They have answered that one on screen already.", false);
				break;
			}
			case "exercise": {
				// The words come first: setting an exercise up takes the lesson a while.
				tell(session, id, decision.say || "I'll put something on your screen.", true);
				const outcome = await deps.exercise(session.chatId, decision.request, decision.when, card);
				tell(session, id, outcome === "started" ? "The lesson is preparing the exercise. Go on talking until it is there." : "The exercise comes right after the question that is open now.", false);
			}
		}
	}

	/** The lesson moved on: the learner answered on screen, or the tutor wrote or posed something. */
	function lessonChanged(session: Session, settled: boolean) {
		if (session.phase === "connecting") return; // told once the line is up
		const record = deps.getChat(session.chatId);
		if (!record || record.messages.length === session.known) return;
		const news = record.messages.slice(session.known);
		session.known = record.messages.length;
		// A paused call that is forgotten ends, however long the learner goes on with the cards.
		if (!session.paused) inUse(session);
		const report = (text: string, speak: boolean) => {
			const update = updateOf(text, speak);
			if (session.held || session.paused) session.news = update;
			else session.call.send(update);
		};
		const open = extractLiveSessionContext(record).activePrompt;
		const screen = open ? `On screen now: ${open}` : "Nothing is open on screen now.";
		// An answer, or a card set aside, is always the first new message.
		const first = news[0]!;
		const aside = first.role === "toolResult" && /"dismissed":true|"plugin-question-cancelled"/.test(JSON.stringify(first.details ?? null));
		const did = first.role !== "toolResult" ? "" : aside ? "they set a card aside. " : "they answered on screen. ";
		if (!settled) {
			// More cards are open and the tutor has not spoken yet: the answer itself is the news.
			const answer = aside ? "" : extractAnswer(first);
			report(`Lesson: ${answer ? `they answered on screen: ${fitUpdate(answer, 220)} ` : did}${fitUpdate(screen, 210)}`, false);
			return;
		}
		const wrote = extractTurnSpokenSummary(news);
		// The tutor's words get most of the room, but never push out what is on screen.
		report(`Lesson: ${did}${wrote ? `The feedback and text there: ${fitUpdate(wrote, 300)} ` : ""}${fitUpdate(screen, 130)}`, true);
	}

	function end(session: Session, how: { error?: string; quiet?: true } = {}): Promise<void> {
		if (session.closing) return session.closing;
		const closing = session.closing = hangUp(session, how).finally(() => { if (leaving.get(session.chatId) === closing) leaving.delete(session.chatId); });
		leaving.set(session.chatId, closing);
		return closing;
	}
	async function hangUp(session: Session, how: { error?: string; quiet?: true }) {
		session.ended = how;
		for (const timer of [session.detach, session.quiet]) clearTimeout(timer);
		session.unsubscribe?.();
		if (sessions.get(session.chatId) === session) { sessions.delete(session.chatId); setOnCall(session.chatId, false); }
		// Hanging up can still bring the last words.
		await session.call.close().catch(() => {});
		session.abort.abort();
		finishTurn(session, "user");
		finishTurn(session, "assistant");
		emit("record-changed", { chatId: session.chatId });
		if (how.error) send(session, { type: "error", message: how.error });
		send(session, { type: "ended", ...how });
		session.listeners.clear();
		const turns = session.history.filter((entry) => entry.turn > session.before[entry.role]);
		if (turns.some((entry) => entry.role === "user")) deps.ended(session.chatId, turns);
	}

	function onEvent(session: Session, event: LiveWireEvent) {
		if (event.type === "speech") {
			if (!session.ended) inUse(session);
			session.dialogue.fragment(event);
			return;
		}
		if (session.ended) return;
		switch (event.type) {
			case "delegation": session.dialogue.request(event.id); break;
			case "closed": void end(session, event.reason === "remote_hangup" || event.reason === "close_requested" ? {} : { error: event.reason === "expired" ? "This call reached its longest length. Start a new one to go on." : "GPT Live ended the call." }); break;
			case "error": void end(session, { error: event.message }); break;
			case "refused": console.warn(`[live] update refused (${session.chatId}): ${event.code}`); break;
			case "started": case "muted": case "unmuted": break;
		}
	}

	function availability(): LiveAvailability {
		return { available: Boolean(deps.apiKey()), voices: LIVE_VOICES, defaultVoice: DEFAULT_LIVE_VOICE };
	}

	async function start(params: { chatId: string; sdpOffer: string; voice?: string }): Promise<{ liveId: string; sdpAnswer: string }> {
		const apiKey = deps.apiKey();
		if (!apiKey) throw new LiveSessionError(503, "not_connected", LIVE_NOT_CONNECTED);
		const previous = sessions.get(params.chatId);
		await (previous ? end(previous) : leaving.get(params.chatId));
		const record = deps.getChat(params.chatId);
		if (!record) throw new LiveSessionError(404, "not_found", "Unknown chat");
		const history = sanitizeLiveTranscript(record.liveTranscript, { markFinal: true });
		const context = extractLiveSessionContext({ ...record, liveTranscript: history });
		// Whatever a plugin says, the call starts without it rather than not at all.
		const notes = await deps.notes({ chatId: params.chatId }).catch(() => undefined);
		const abort = new AbortController();
		const voice = isLiveVoice(params.voice) ? params.voice : DEFAULT_LIVE_VOICE;
		const session: Session = {
			id: randomUUID(), chatId: params.chatId, voice, phase: "connecting", paused: false, held: false, abort,
			turn: newestVoiceTurns(history), before: newestVoiceTurns(history), history, known: record.messages.length, outbox: [], silence: {}, listeners: new Set(),
			wishes: { open: 0, done: Promise.resolve() },
			dialogue: new LiveDialogue((role, text, fresh) => caption(session, role, text, fresh), (id) => delegated(session, id)),
			call: deps.createTransport({
				apiKey, sdpOffer: params.sdpOffer, voice, signal: abort.signal, onEvent: (event) => onEvent(session, event),
				instructions: liveInstructions({
					title: record.title, practice: record.kind === "practice", wishes: deps.wishes(), notes,
					plan: context.planSummary, open: context.activePrompt, recent: context.recentTurns, earlierCall: context.priorVoiceTurns,
				}),
			}),
		};
		sessions.set(params.chatId, session);
		setOnCall(params.chatId, true);
		session.unsubscribe = deps.onServerEvent((event) => {
			if ((event as { chatId?: string }).chatId !== session.chatId || session.ended) return;
			if (event.type === "turn-settled") lessonChanged(session, true);
			// A card answered inside a set wakes no turn; a request or a transcript changes no message.
			else if (event.type === "record-changed") lessonChanged(session, false);
		});
		try { await session.call.connect(); }
		catch (error) {
			await end(session);
			throw new LiveSessionError(502, error instanceof LiveSignalingError ? "signaling_failed" : "connect_failed", error instanceof Error ? error.message : "Live Voice could not connect.");
		}
		const sdpAnswer = session.call.sdpAnswer;
		if (session.ended || !sdpAnswer) throw new LiveSessionError(502, "connect_failed", session.ended?.error ?? "Live Voice ended while it was starting.");
		session.detach = setTimeout(() => { if (!session.listeners.size) void end(session); }, Math.max(grace, FIRST_ATTACH_MS));
		session.detach.unref?.();
		inUse(session);
		showPhase(session);
		// The tutor may have posed a card while the line was coming up.
		lessonChanged(session, true);
		return { liveId: session.id, sdpAnswer };
	}

	function subscribe(chatId: string, liveId: string): ReadableStream<Uint8Array> | null {
		const session = sessions.get(chatId);
		if (session?.id !== liveId) return null;
		const encoder = new TextEncoder();
		let listener: ((event: LiveClientEvent) => void) | undefined, heartbeat: ReturnType<typeof setInterval> | undefined;
		return new ReadableStream<Uint8Array>({
			start(controller) {
				clearTimeout(session.detach);
				const write = (text: string) => { try { controller.enqueue(encoder.encode(text)); } catch { /* the page is gone */ } };
				listener = (event) => {
					write(`data: ${JSON.stringify(event)}\n\n`);
					if (event.type === "ended") { clearInterval(heartbeat); try { controller.close(); } catch { /* already closed */ } }
				};
				session.listeners.add(listener);
				listener({ type: "phase", phase: session.phase });
				for (const entry of session.history) if (entry.turn > session.before[entry.role]) listener({ type: "transcript", entry });
				heartbeat = setInterval(() => write(": ping\n\n"), HEARTBEAT_MS);
				heartbeat.unref?.();
			},
			cancel() {
				clearInterval(heartbeat);
				if (listener) session.listeners.delete(listener);
				if (session.listeners.size || session.ended) return;
				session.detach = setTimeout(() => { if (!session.listeners.size) void end(session); }, grace);
				session.detach.unref?.();
			},
		});
	}

	/** Pause is the learner's; hold is the page's, while it plays or records audio. */
	function quieten(chatId: string, liveId: string, change: { paused?: boolean; held?: boolean }): boolean {
		const session = sessions.get(chatId);
		if (session?.id !== liveId) return false;
		const silent = session.paused || session.held;
		session.paused = change.paused ?? session.paused;
		session.held = change.held ?? session.held;
		const now = session.paused || session.held;
		if (now !== silent && !session.call.send({ type: now ? "session.input_audio.mute" : "session.input_audio.unmute" })) return false;
		if (!now) {
			for (const update of [...session.outbox.splice(0), ...(session.news ? [session.news] : [])]) session.call.send(update);
			session.news = undefined;
		}
		inUse(session);
		showPhase(session);
		return true;
	}

	function transcript(chatId: string): LiveTranscriptEntry[] | null {
		const active = sessions.get(chatId);
		if (active) return [...active.history];
		const record = deps.getChat(chatId);
		return record && sanitizeLiveTranscript(record.liveTranscript, { markFinal: true });
	}

	async function stop(chatId: string, liveId?: string): Promise<boolean> {
		const session = sessions.get(chatId);
		if (!session || (liveId && session.id !== liveId)) return false;
		await end(session);
		return true;
	}

	return { availability, start, subscribe, quieten, transcript, stop, activeLiveId: (chatId: string) => sessions.get(chatId)?.id };
}
export type LiveSessionManager = ReturnType<typeof createLiveSessionManager>;

async function answerBySpeech(chatId: string, text: string, card: string | undefined): Promise<"taken" | "unclear" | "late"> {
	const record = stores.chatStore.getChat(chatId);
	if (!record || openCardOf(record.messages) !== card || answerOnItsWay(chatId)) return "late";
	const input = resolveSpokenInput(record.messages, text);
	if (!input) return "unclear";
	const response = await handleChatInput(chatId, input);
	if (!response.ok) throw new Error((await response.json().catch(() => ({})) as { error?: string }).error || "The answer could not be saved.");
	return "taken";
}

const KEY = Symbol.for("lh.live.sessionManager");
export function liveSessionManager(): LiveSessionManager {
	const g = globalThis as typeof globalThis & { [KEY]?: LiveSessionManager };
	watchRequests();
	return g[KEY] ??= createLiveSessionManager({
		getChat: (chatId) => stores.chatStore.getChat(chatId),
		saveTranscript: (chatId, entries) => { stores.chatStore.updateLiveTranscript(chatId, () => entries); },
		apiKey: liveApiKey,
		wishes: () => effectiveSettings().agent.livePrompt ?? undefined,
		notes: async (input) => gatherLiveContext(await getPluginHost(), input),
		decide, exercise: requestExercise, answer: answerBySpeech, onServerEvent,
		ended: (chatId, turns) => { void getPluginHost().then((host) => tellPluginsCallEnded(host, chatId, turns)).catch(() => {}); },
		createTransport: (options) => new LiveTransport(options),
	});
}
export const liveApiKey = () => keyValue("OPENAI_API_KEY")?.trim() || undefined;

const noStore = { headers: { "Cache-Control": "no-store" } };
const refuse = (error: string, status: number) => Response.json({ error }, { status });

export function liveAvailabilityResponse(): Response {
	return Response.json(liveSessionManager().availability(), noStore);
}

export async function handleLiveStartRequest(chatId: string, request: Request): Promise<Response> {
	const body = await request.json().catch(() => null) as { sdpOffer?: unknown; voice?: unknown } | null;
	if (typeof body?.sdpOffer !== "string" || !body.sdpOffer.trim()) return refuse("A non-empty WebRTC SDP offer is required.", 400);
	try {
		return Response.json(await liveSessionManager().start({ chatId, sdpOffer: body.sdpOffer, voice: typeof body.voice === "string" ? body.voice : undefined }));
	} catch (error) {
		const known = error instanceof LiveSessionError;
		console.error(`[live] start failed (${chatId}): ${error instanceof Error ? error.message : String(error)}`);
		return Response.json({ error: known ? error.message : "Live Voice failed to start.", ...(known ? { code: error.code } : {}) }, { status: known ? error.status : 500 });
	}
}

/** Reads the note a new call would get, without connecting. */
export async function handleLivePreviewRequest(chatId: string, plugin: string): Promise<Response> {
	const record = stores.chatStore.getChat(chatId);
	if (!record) return refuse("Unknown lesson", 404);
	const context = extractLiveSessionContext(record);
	const note = await livePluginNote(await getPluginHost(), plugin, { chatId });
	return Response.json({ active: !!liveSessionManager().activeLiveId(chatId), pending: context.hasPendingQuestion, plan: !!context.planSummary, recent: !!context.recentTurns, priorVoice: !!context.priorVoiceTurns, note: note ?? null }, noStore);
}

export function handleLiveEventsRequest(chatId: string, request: Request): Response {
	const liveId = new URL(request.url).searchParams.get("liveId")?.trim();
	const manager = liveSessionManager();
	if (!liveId) {
		const transcript = manager.transcript(chatId);
		if (!transcript) return refuse("Unknown chat", 404);
		return Response.json({ transcript, waiting: stores.chatStore.getChat(chatId)?.liveRequest ?? null }, noStore);
	}
	const stream = manager.subscribe(chatId, liveId);
	return stream ? new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } })
		: refuse("Live session not found", 404);
}

/** `{ liveId, paused? , held? }` for a running call, or `{ cancel }` for the waiting request. */
export async function handleLiveChangeRequest(chatId: string, request: Request): Promise<Response> {
	const body = await request.json().catch(() => null) as { liveId?: unknown; paused?: unknown; held?: unknown; cancel?: unknown } | null;
	if (typeof body?.cancel === "string") return cancelRequest(chatId, body.cancel) ? Response.json({ ok: true }) : refuse("This request is no longer waiting.", 409);
	const flag = (value: unknown) => typeof value === "boolean" ? value : undefined;
	if (typeof body?.liveId !== "string" || (flag(body.paused) === undefined && flag(body.held) === undefined)) return refuse("liveId and paused or held are required", 400);
	return liveSessionManager().quieten(chatId, body.liveId, { paused: flag(body.paused), held: flag(body.held) }) ? Response.json({ ok: true }) : refuse("Live session not found", 404);
}

export async function handleLiveStopRequest(chatId: string, request: Request): Promise<Response> {
	const params = new URL(request.url).searchParams, manager = liveSessionManager();
	if (params.get("clearTranscript") !== "1") {
		await manager.stop(chatId, params.get("liveId")?.trim() || undefined);
		return Response.json({ ok: true });
	}
	if (manager.activeLiveId(chatId)) return refuse("End the call before clearing the transcript.", 409);
	stores.chatStore.updateLiveTranscript(chatId, () => []);
	emit("record-changed", { chatId });
	return Response.json({ ok: true });
}
