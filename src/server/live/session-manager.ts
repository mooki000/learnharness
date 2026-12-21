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
import { fitUpdate, LIVE_NOT_CONNECTED, LiveDialogue, type LiveWireEvent } from "./openai.ts";
import { setOnCall } from "./presence.ts";
import { cancelRequest, requestExercise, watchRequests, type RequestOutcome } from "./requests.ts";
import { extractLiveSessionContext, extractTurnSpokenSummary, resolveSpokenInput } from "./speech-extract.ts";
import { LiveSignalingError, LiveTransport, type LiveCall, type LiveTransportOptions } from "./transport.ts";

const DETACH_GRACE_MS = 3_500, FIRST_ATTACH_MS = 10_000, HEARTBEAT_MS = 15_000;
/** A forgotten call costs money by the minute. */
const QUIET_END_MS = 10 * 60_000;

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
	exercise: (chatId: string, request: string, when: "now" | "next") => Promise<RequestOutcome>;
	/** Submits a spoken choice. False when it names none of the options. */
	answer: (chatId: string, text: string) => Promise<boolean>;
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
	call: LiveCall;
	dialogue: LiveDialogue;
	abort: AbortController;
	turn: { user: number; assistant: number };
	history: LiveTranscriptEntry[];
	/** Turns up to here belong to earlier calls. */
	before: { user: number; assistant: number };
	/** The one delegation being worked on; a newer one replaces it. */
	work?: { id: string; abort: AbortController };
	/** Messages of the lesson the voice already knows about. */
	known: number;
	/** Updates kept back while the call is held or paused. */
	outbox: object[];
	listeners: Set<(event: LiveClientEvent) => void>;
	detach?: ReturnType<typeof setTimeout>;
	quiet?: ReturnType<typeof setTimeout>;
	unsubscribe?: () => void;
}

export function createLiveSessionManager(deps: LiveSessionDeps) {
	const sessions = new Map<string, Session>();
	const grace = deps.detachGraceMs ?? DETACH_GRACE_MS, quietMs = deps.quietEndMs ?? QUIET_END_MS;

	const send = (session: Session, event: LiveClientEvent) => { for (const listener of [...session.listeners]) listener(event); };
	const rest = (session: Session): LivePhase => session.paused ? "paused" : session.held ? "held" : session.work ? "working" : "listening";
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
	function tell(session: Session, text: string, speak: boolean, delegation: string | null = null) {
		const update = { type: speak ? "session.commentary.append" : "session.thinking.append", delegation_id: delegation, content: fitUpdate(text) };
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
	}
	/** A turn is saved once a new one of the same speaker begins, and at the end of the call. */
	function finishTurn(session: Session, role: "user" | "assistant") {
		const open = session.history.find((entry) => entry.role === role && entry.turn === session.turn[role] && !entry.final);
		if (!open) return;
		const entry = { ...open, final: true };
		session.history = upsertLiveTranscript(session.history, entry);
		deps.saveTranscript(session.chatId, session.history);
		send(session, { type: "transcript", entry });
	}

	async function delegated(session: Session, id: string) {
		session.work?.abort.abort();
		const work = session.work = { id, abort: new AbortController() };
		showPhase(session);
		inUse(session);
		const current = () => session.work === work && !session.ended;
		try {
			const record = deps.getChat(session.chatId);
			if (!record) throw new Error("This lesson is gone.");
			const open = extractLiveSessionContext(record).activePrompt;
			const decision = await deps.decide(record, session.history, open, AbortSignal.any([work.abort.signal, session.abort.signal]));
			if (!current()) return;
			switch (decision.action) {
				case "ignore":
					tell(session, "That was not meant for you. Say nothing.", false, id);
					break;
				case "reply":
					tell(session, decision.say || "I didn't catch that. Could you say it again?", true, id);
					break;
				case "answer":
					if (await deps.answer(session.chatId, decision.answer)) tell(session, "Their answer is in. The lesson looks at it now.", false, id);
					else tell(session, "Ask which of the options on the screen they mean.", true, id);
					break;
				case "exercise": {
					// The words come first: setting an exercise up takes the lesson a while.
					tell(session, decision.say || "I'll put something on your screen.", true, id);
					const outcome = await deps.exercise(session.chatId, decision.request, decision.when);
					tell(session, outcome === "started" ? "The lesson is preparing the exercise. Go on talking until it is there." : "The exercise comes right after the question that is open now.", false, id);
				}
			}
		} catch (error) {
			if (!current()) return;
			console.warn(`[live] delegation failed (${session.chatId}): ${error instanceof Error ? error.message : String(error)}`);
			tell(session, `The lesson could not do that: ${error instanceof Error ? error.message : "it is unavailable"} Tell the learner briefly and go on talking.`, true, id);
		} finally {
			if (session.work === work) session.work = undefined;
			if (!session.ended) showPhase(session);
		}
	}

	/** The lesson moved on: the learner answered on screen, or the tutor wrote or posed something. */
	function lessonChanged(session: Session, settled: boolean) {
		const record = deps.getChat(session.chatId);
		if (!record || record.messages.length === session.known) return;
		const news = record.messages.slice(session.known);
		session.known = record.messages.length;
		inUse(session);
		const open = extractLiveSessionContext(record).activePrompt;
		const screen = open ? `On screen now: ${open}` : "Nothing is open on screen now.";
		// An answer, or a card set aside, is always the first new message.
		const first = news[0]!;
		const aside = first.role === "toolResult" && /"dismissed":true|"plugin-question-cancelled"/.test(JSON.stringify(first.details ?? null));
		const did = first.role !== "toolResult" ? "" : aside ? "they set a card aside. " : "they answered on screen. ";
		if (!settled) { tell(session, `Lesson: ${did}${screen}`, false); return; }
		const wrote = extractTurnSpokenSummary(news);
		// The tutor's words get most of the room, but never push out what is on screen.
		tell(session, `Lesson: ${did}${wrote ? `The feedback and text there: ${fitUpdate(wrote, 300)} ` : ""}${fitUpdate(screen, 130)}`, true);
	}

	async function end(session: Session, how: { error?: string; quiet?: true } = {}) {
		if (session.ended) return;
		session.ended = how;
		for (const timer of [session.detach, session.quiet]) clearTimeout(timer);
		session.unsubscribe?.();
		session.dialogue.clear();
		if (sessions.get(session.chatId) === session) { sessions.delete(session.chatId); setOnCall(session.chatId, false); }
		// Hanging up can still bring the last words.
		await session.call.close().catch(() => {});
		session.abort.abort();
		finishTurn(session, "user");
		finishTurn(session, "assistant");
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
		if (previous) await end(previous);
		const record = deps.getChat(params.chatId);
		if (!record) throw new LiveSessionError(404, "not_found", "Unknown chat");
		const history = sanitizeLiveTranscript(record.liveTranscript, { markFinal: true });
		const context = extractLiveSessionContext({ ...record, liveTranscript: history });
		// Whatever a plugin says, the call starts without it rather than not at all.
		const notes = await deps.notes({ chatId: params.chatId, ...(context.hasPendingQuestion ? { open: true as const } : {}) }).catch(() => undefined);
		const abort = new AbortController();
		const voice = isLiveVoice(params.voice) ? params.voice : DEFAULT_LIVE_VOICE;
		const session: Session = {
			id: randomUUID(), chatId: params.chatId, voice, phase: "connecting", paused: false, held: false, abort,
			turn: newestVoiceTurns(history), before: newestVoiceTurns(history), history, known: record.messages.length, outbox: [], listeners: new Set(),
			dialogue: new LiveDialogue((role, text, fresh) => caption(session, role, text, fresh), (id) => { void delegated(session, id); }),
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
				for (const entry of session.history) listener({ type: "transcript", entry });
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
		if (!now) for (const update of session.outbox.splice(0)) session.call.send(update);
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

async function answerBySpeech(chatId: string, text: string): Promise<boolean> {
	const record = stores.chatStore.getChat(chatId);
	const input = record && resolveSpokenInput(record.messages, text);
	if (!input) return false;
	const response = await handleChatInput(chatId, input);
	if (!response.ok) throw new Error((await response.json().catch(() => ({})) as { error?: string }).error || "The answer could not be saved.");
	return true;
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
	const note = await livePluginNote(await getPluginHost(), plugin, { chatId, ...(context.hasPendingQuestion ? { open: true } : {}) });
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
