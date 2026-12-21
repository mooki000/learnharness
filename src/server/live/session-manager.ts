import { randomUUID } from "node:crypto";
import { handoffPrompt, livePractice, spokenHandoff, type LiveFocus } from "../../core/live-handoff.ts";
import { activeProblemOf, hasUnresolvedQuestion } from "../../core/native-messages.ts";
import { compactionInFlight } from "../compaction.ts";
import { emit } from "../../core/events.ts";
import {
	DEFAULT_LIVE_VOICE,
	LIVE_VOICES,
	DEFAULT_OPENAI_LIVE_VOICE,
	OPENAI_LIVE_VOICES,
	sanitizeLiveTranscript,
	upsertLiveTranscript,
	type LiveAvailability,
	type LiveClientEvent,
	type LivePhase,
	type LiveTranscriptEntry,
	type LiveVoiceId,
} from "../../core/contracts/live.ts";
import type { PlanTree } from "../../core/contracts/plan.ts";
import {
	pendingPluginQuestionOf,
	type LhMessage,
} from "../../core/native-messages.ts";
import { sideSegmentId } from "../../core/side-chat.ts";
import type { ChatInput } from "../../core/input-events.ts";
import {
	nativeSubscriptionConnected,
	nativeSubscriptionModels,
	refreshSubscriptionModels,
	subscriptionAbortController,
	subscriptionLease,
	subscriptionScope,
} from "../../agent/subscription-bridge.ts";
import { handleChatInput } from "../chat-handler.ts";
import { prepareAndSteerChat } from "../jobs.ts";
import { gatherLiveContext, livePluginNote, type LiveContextInput } from "../plugin-live-context.ts";
import { getPluginHost } from "../plugins.ts";
import { sideChats } from "../side-chat.ts";
import { effectiveSettings, stores } from "../stores.ts";
import { isTurnRunning } from "../turn-liveness.ts";
import { runningTurn } from "../turn-runs.ts";
import { confirmLiveRoute, liveRoute, selectedOpenAI } from "./provider.ts";
import { LiveDialogue } from "./openai.ts";
import {
	buildDelegationContextAppend,
	buildInputAudioPause,
	buildInputAudioResume,
	buildSessionContextAppend,
	buildTutorLiveInstructions,
	buildTutorLiveSessionSeed,
	chunkUtf8,
	estimateLiveContextTokens,
	extractAccountIdFromJwt,
	formatAgentFinalMessage,
	type LiveWireEvent,
} from "./protocol.ts";
import {
	buildCompactLiveMemorySummary,
	extractAssistantCommentary,
	extractLiveSessionContext,
	extractTurnSpokenSummary,
	resolveSpokenInput,
} from "./speech-extract.ts";
import {
	LiveSignalingError,
	LiveTransport,
	resolveLiveEndpointConfig,
	type CodexLiveAuth,
	type LiveEndpointConfig,
	type LiveTransportOptions,
} from "./transport.ts";

const DETACH_GRACE_MS = 3_500;
/** How long a delegated tutor turn is followed before the call answers without it. */
const TURN_FOLLOW_MAX_MS = 10 * 60_000;
const TURN_SETTLE_POLL_MS = 50;
const STILL_WORKING_MESSAGE = "The tutor is still working on this. Its answer will appear on screen.";
const HEARTBEAT_MS = 15_000;

export class LiveSessionError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "LiveSessionError";
		this.status = status;
		this.code = code;
	}
}

export interface LiveSessionDeps {
	getChat: (chatId: string) => {
		id: string;
		title?: string;
		kind?: string;
		tree?: PlanTree;
		messages: LhMessage[];
		liveTranscript?: LiveTranscriptEntry[];
	} | null;
	saveLiveTranscript?: (chatId: string, entries: LiveTranscriptEntry[]) => void;
	// FORK: `live` marks a delegated spoken turn; handleChatInput passes it on to plugins only.
	runChatInput: (chatId: string, input: ChatInput, options?: { live?: boolean }) => Promise<Response>;
	askSideQuestion?: (chatId: string, text: string, anchorMessageId: string) => Promise<Response>;
	getLivePrompt?: () => string | undefined;
	// FORK: the plugins' note on the lesson, asked once when a call starts (plugin-live-context.ts).
	getLiveContext?: (input: LiveContextInput) => Promise<string | undefined>;
	steerChat: (chatId: string, text: string) => Promise<"accepted" | "settled" | "stale">;
	isRunning: (chatId: string) => boolean;
	getRunningTurn: (chatId: string) => { subscribe(): ReadableStream<Uint8Array> } | undefined;
	/** How long a delegated turn is followed; tests shorten it. */
	turnFollowMaxMs?: number;
	getEndpoint: () => LiveEndpointConfig | undefined;
	getOpenAI?: typeof selectedOpenAI;
	refreshCodex: () => Promise<void>;
	isCodexConnected: () => boolean;
	leaseCodexAuth: () => Promise<CodexLiveAuth>;
	watchCodexAbort: () => { controller: AbortController; release: () => void };
	createTransport: (options: LiveTransportOptions) => Pick<LiveTransport, "connect" | "send" | "close" | "sdpAnswer">;
	detachGraceMs?: number;
}

export interface LiveSessionManager {
	availability(): Promise<LiveAvailability>;
	start(params: { chatId: string; sdpOffer: string; voice?: string; mode?: string }): Promise<{ liveId: string; sdpAnswer: string; voice: LiveVoiceId }>;
	subscribe(chatId: string, liveId: string): ReadableStream<Uint8Array> | null;
	setPaused(chatId: string, liveId: string | undefined, paused: boolean): Promise<boolean>;
	getTranscript(chatId: string): LiveTranscriptEntry[] | null;
	clearTranscript(chatId: string): boolean;
	stop(chatId: string, liveId?: string): Promise<boolean>;
	activeLiveId(chatId: string): string | undefined;
}

interface ManagedLiveSession {
	liveId: string;
	chatId: string;
	voice: LiveVoiceId;
	phase: LivePhase;
	paused: boolean;
	ended: boolean;
	endError?: string;
	activeDelegationId?: string;
	delegationQueue: Promise<void>;
	dialogue?: LiveDialogue;
	userText: string;
	userFinal: boolean;
	userTurn: number;
	assistantText: string;
	assistantFinal: boolean;
	assistantTurn: number;
	activeUserTurnId?: string;
	activeAssistantTurnId?: string;
	turnRoles: Map<string, "user" | "assistant">;
	started: boolean;
	connected: boolean;
	contextSeeded: boolean;
	lastTranscript?: LiveTranscriptEntry;
	transcriptHistory: LiveTranscriptEntry[];
	transcriptDirty: boolean;
	subscribers: Set<(event: LiveClientEvent) => void>;
	detachTimer?: ReturnType<typeof setTimeout>;
	releaseAbort?: () => void;
	transport?: Pick<LiveTransport, "connect" | "send" | "close" | "sdpAnswer">;
	stop: (error?: string) => Promise<void>;
}

/** Reads a turn's stream to its end, or until `signal` aborts: a stream that stays open
 *  without sending anything must not hold the caller for ever. */
async function consumeTurnSse(
	stream: ReadableStream<Uint8Array>,
	onCommentary: (text: string) => void,
	signal?: AbortSignal,
): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	// Cancelling makes the pending read resolve as done.
	const stop = () => { void reader.cancel().catch(() => {}); };
	if (signal?.aborted) stop();
	else signal?.addEventListener("abort", stop, { once: true });
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let idx = buffer.indexOf("\n\n");
			while (idx !== -1) {
				const frame = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 2);
				for (const line of frame.split("\n")) {
					if (!line.startsWith("data: ")) continue;
					const payload = line.slice(6).trim();
					if (!payload || payload === "[DONE]") continue;
					try {
						const event = JSON.parse(payload) as { type?: string; message?: LhMessage };
						if (
							event.type === "message_end" &&
							event.message?.role === "assistant" &&
							event.message.stopReason === "toolUse"
						) {
							const commentary = extractAssistantCommentary(event.message);
							if (commentary) onCommentary(commentary);
						}
					} catch { /* ignore malformed SSE line */ }
				}
				idx = buffer.indexOf("\n\n");
			}
		}
	} finally {
		signal?.removeEventListener("abort", stop);
		reader.releaseLock();
	}
}

async function consumeSideNdjson(stream: ReadableStream<Uint8Array>): Promise<{ text?: string; error?: string }> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let latestText = "";
	let errorText: string | undefined;
	const handleLine = (rawLine: string) => {
		const trimmed = rawLine.trim();
		if (!trimmed) return;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (typeof parsed !== "object" || parsed === null) return;
			const event = parsed as {
				type?: unknown;
				text?: unknown;
				error?: unknown;
				thread?: { messages?: { role?: unknown; text?: unknown; error?: unknown }[] };
			};
			if (event.type === "text" && typeof event.text === "string") {
				latestText = event.text;
			} else if (event.type === "done" && Array.isArray(event.thread?.messages)) {
				const last = event.thread.messages.at(-1);
				if (last?.role === "assistant") {
					if (typeof last.text === "string" && last.text.trim()) latestText = last.text;
					if (typeof last.error === "string" && last.error.trim()) errorText = last.error;
				}
			} else if (event.type === "error" && typeof event.error === "string") {
				errorText = event.error;
			}
		} catch { /* ignore malformed NDJSON frame */ }
	};
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let idx = buffer.indexOf("\n");
			while (idx !== -1) {
				handleLine(buffer.slice(0, idx));
				buffer = buffer.slice(idx + 1);
				idx = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.trim()) handleLine(buffer);
	} finally {
		reader.releaseLock();
	}
	return {
		...(latestText.trim() ? { text: latestText.trim() } : {}),
		...(errorText ? { error: errorText } : {}),
	};
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
	const trimmed = text.trim();
	if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) return trimmed;
	const chunk = chunkUtf8(trimmed, Math.max(4, maxBytes - 3))[0] ?? "";
	return `${chunk.trimEnd()}…`;
}

function buildPendingFallbackPayload(
	record: { messages: readonly LhMessage[]; tree?: PlanTree; liveTranscript?: readonly LiveTranscriptEntry[] },
	baseHint: string,
	sideError?: string,
): { commentary?: string; finalMessage: string } {
	const ctx = extractLiveSessionContext(record);
	const commentaryParts: string[] = [];
	if (ctx.planSummary) commentaryParts.push(`Lesson plan overview:\n${ctx.planSummary}`);
	if (ctx.recentTurns) commentaryParts.push(`Recent conversation:\n${ctx.recentTurns}`);
	if (ctx.priorVoiceTurns) commentaryParts.push(`Prior Live Voice conversation:\n${ctx.priorVoiceTurns}`);
	commentaryParts.push(baseHint);

	const shortError = sideError?.trim()
		? truncateUtf8Bytes(sideError.trim().split(/\r?\n/, 1)[0] ?? "", 85)
		: "";
	const errorPart = shortError ? `Tutor model error: ${shortError} (switch models in this chat).` : "";
	const instructionPart = "Answer directly from your session memory without spoiling any open quiz; only ask for a quiz pick if they are answering it.";
	const fixedParts = [errorPart, instructionPart].filter(Boolean);
	const fixedBytes = Buffer.byteLength(fixedParts.join(" "), "utf8");
	const memoryPrefix = " Your session memory: ";
	const memoryBudget = Math.max(0, 470 - fixedBytes - Buffer.byteLength(memoryPrefix, "utf8") - 1);
	const rawMemory = buildCompactLiveMemorySummary(record);
	const compactMemory = rawMemory && memoryBudget >= 24 ? truncateUtf8Bytes(rawMemory, memoryBudget) : "";
	const finalMessage = compactMemory
		? `${fixedParts.join(" ")}${memoryPrefix}${compactMemory}.`
		: truncateUtf8Bytes(fixedParts.join(" "), 470);

	return {
		...(commentaryParts.length > 0 ? { commentary: commentaryParts.join("\n\n") } : {}),
		finalMessage,
	};
}

function logLiveDiagnostic(message: string): void {
	if (process.env.NODE_ENV !== "test") {
		console.info(message);
	}
}

async function extractErrorFromResponse(res: Response): Promise<string> {
	try {
		const contentType = res.headers.get("content-type") ?? "";
		if (contentType.includes("application/json")) {
			const data = (await res.json()) as { error?: string; message?: string };
			if (typeof data.error === "string" && data.error.trim()) return data.error.trim();
			if (typeof data.message === "string" && data.message.trim()) return data.message.trim();
		} else {
			const text = (await res.text()).trim();
			if (text) return text.slice(0, 300);
		}
	} catch { /* ignore parse failure */ }
	return `The tutor request failed (${res.status}).`;
}

export function createLiveSessionManager(deps: LiveSessionDeps): LiveSessionManager {
	const sessions = new Map<string, ManagedLiveSession>();
	const detachGraceMs = deps.detachGraceMs ?? DETACH_GRACE_MS;

	function emitEvent(session: ManagedLiveSession, event: LiveClientEvent) {
		for (const listener of session.subscribers) {
			try { listener(event); } catch { /* observer isolation */ }
		}
	}

	function setPhase(session: ManagedLiveSession, phase: LivePhase) {
		if (session.phase === phase) return;
		session.phase = phase;
		emitEvent(session, { type: "phase", phase });
	}

	function persistTranscript(session: ManagedLiveSession, markFinal: boolean = false) {
		if (!deps.saveLiveTranscript) return;
		const snapshot = sanitizeLiveTranscript(session.transcriptHistory, { markFinal });
		if (markFinal) {
			session.transcriptHistory = snapshot;
		}
		deps.saveLiveTranscript(session.chatId, snapshot);
		session.transcriptDirty = false;
	}

	function emitTranscript(session: ManagedLiveSession, role: "user" | "assistant", text: string, final: boolean) {
		const trimmed = text.trim();
		if (!trimmed) return;
		const turn = role === "user" ? session.userTurn : session.assistantTurn;
		if (role === "user") {
			session.userText = trimmed;
			session.userFinal = final;
		} else {
			session.assistantText = trimmed;
			session.assistantFinal = final;
		}
		const existing = session.transcriptHistory.find((item) => item.role === role && item.turn === turn);
		if (existing && existing.text === trimmed && existing.final === final) return;
		const entry: LiveTranscriptEntry = { role, turn, text: trimmed, final };
		session.lastTranscript = entry;
		session.transcriptHistory = upsertLiveTranscript(session.transcriptHistory, entry);
		session.transcriptDirty = true;
		if (final) {
			persistTranscript(session, false);
		}
		emitEvent(session, { type: "transcript", entry });
	}
	function applyTranscriptDelta(session: ManagedLiveSession, role: "user" | "assistant", delta: string) {
		if (!delta) return;
		const current = role === "user" ? session.userText : session.assistantText;
		const isFinal = role === "user" ? session.userFinal : session.assistantFinal;
		const trimmedDelta = delta.trimStart();
		let next: string;
		if (!current) {
			if (role === "user") session.userTurn += 1;
			else session.assistantTurn += 1;
			next = delta;
		} else if (isFinal) {
			if (trimmedDelta === current || (trimmedDelta.length > 0 && current.endsWith(trimmedDelta))) return;
			if (role === "user") session.userTurn += 1;
			else session.assistantTurn += 1;
			next = delta;
		} else if (delta.startsWith(current)) {
			next = delta;
		} else if (trimmedDelta.startsWith(current)) {
			next = trimmedDelta;
		} else if (current.endsWith(delta) || (trimmedDelta.length > 0 && current.endsWith(trimmedDelta))) {
			next = current;
		} else {
			next = current + delta;
		}
		emitTranscript(session, role, next, false);
	}

	function applyTranscriptFinal(session: ManagedLiveSession, role: "user" | "assistant", transcript: string) {
		if (!transcript) return;
		const current = role === "user" ? session.userText : session.assistantText;
		const isFinal = role === "user" ? session.userFinal : session.assistantFinal;
		if (!current) {
			if (role === "user") session.userTurn += 1;
			else session.assistantTurn += 1;
		} else if (isFinal) {
			if (transcript === current) return;
			if (role === "user") session.userTurn += 1;
			else session.assistantTurn += 1;
		}
		const merged = !isFinal && current.startsWith(transcript) && current.length > transcript.length ? current : transcript;
		emitTranscript(session, role, merged, true);
	}

	/**
	 * Follows the chat's running turn to its end. The chat POST only acknowledges that a turn
	 * was accepted (it stopped carrying the turn's stream in upstream's "connection diet"), so
	 * a delegated turn is still running when `runChatInput` returns. Without this the call read
	 * out a placeholder ("Done.") seconds after the learner spoke and the live model made up
	 * the rest. The turn's handle is unregistered last, after its messages are saved, so the
	 * record is complete once the handle is gone.
	 *
	 * Bounded as a whole: reading the stream and waiting for the handle both stop at the
	 * deadline, so a turn that hangs, or a stream that stays open and silent, cannot hold the
	 * call. Returns whether the turn settled in time.
	 */
	async function followRunningTurn(chatId: string, onCommentary: (text: string) => void, maxMs = deps.turnFollowMaxMs ?? TURN_FOLLOW_MAX_MS): Promise<boolean> {
		const deadline = Date.now() + maxMs;
		const expired = new AbortController();
		const timer = setTimeout(() => expired.abort(), maxMs);
		try {
			for (let handle = deps.getRunningTurn(chatId); handle; handle = deps.getRunningTurn(chatId)) {
				await consumeTurnSse(handle.subscribe(), onCommentary, expired.signal).catch(() => { /* the record below is what counts */ });
				while (deps.getRunningTurn(chatId) === handle && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, TURN_SETTLE_POLL_MS));
				}
				if (Date.now() >= deadline) return deps.getRunningTurn(chatId) === undefined;
			}
			return true;
		} finally { clearTimeout(timer); }
	}

	/**
	 * What a delegation is answered with once its turn has been followed: what the tutor wrote
	 * since the delegation began; when that is nothing, whether the turn finished. Every
	 * delegation gets an answer, because the live call waits for one: a steered turn that
	 * stalls or writes nothing must not leave it waiting. A turn that is still running has
	 * not answered, so "Done." would be untrue there.
	 */
	function followedTurnReply(chatId: string, beforeCount: number, settled: boolean): string {
		const after = deps.getChat(chatId);
		return extractTurnSpokenSummary(after ? after.messages.slice(beforeCount) : []) || (settled ? "Done." : STILL_WORKING_MESSAGE);
	}

	async function sendDelegationText(session: ManagedLiveSession, delegationItemId: string, text: string, channel?: "commentary") {
		if (session.ended || !session.transport) return;
		const chunks = chunkUtf8(text);
		if (channel === undefined) {
			logLiveDiagnostic(`[live] delegation-final (${session.chatId}): bytes=${Buffer.byteLength(text, "utf8")} chunks=${chunks.length}`);
		}
		for (const chunk of chunks) {
			if (session.ended || !session.transport) return;
			await session.transport.send(session.dialogue ? {
				type: channel === "commentary" ? "session.thinking.append" : "session.commentary.append",
				delegation_id: delegationItemId, content: chunk,
			} : buildDelegationContextAppend(delegationItemId, chunk, channel));
		}
	}
	async function answerViaSideChat(
		chatId: string,
		record: { messages: readonly LhMessage[]; tree?: PlanTree },
		text: string,
	): Promise<{ text?: string; error?: string }> {
		if (!deps.askSideQuestion) return {};
		const anchorId = sideSegmentId(record.messages);
		if (!anchorId) {
			logLiveDiagnostic(`[live] side-question skipped (${chatId}): no-segment`);
			return {};
		}
		try {
			const response = await deps.askSideQuestion(chatId, text, anchorId);
			if (!response.ok || !response.body) {
				const error = await extractErrorFromResponse(response);
				logLiveDiagnostic(`[live] side-question failed (${chatId}): status=${response.status} error=${error.slice(0, 120)}`);
				return { error };
			}
			const result = await consumeSideNdjson(response.body);
			if (!result.text?.trim()) {
				logLiveDiagnostic(
					`[live] side-question empty (${chatId}): hasError=${Boolean(result.error)}${result.error ? ` error=${result.error.slice(0, 120)}` : ""}`,
				);
				return result.error ? { error: result.error } : {};
			}
			return { text: result.text.trim() };
		} catch {
			logLiveDiagnostic(`[live] side-question threw (${chatId})`);
			return {};
		}
	}

	async function handleDelegation(session: ManagedLiveSession, delegationItemId: string, text: string) {
		if (session.ended) return;
		// Check before quiz matching: an open free-text question would
		// otherwise accept the command as its answer. Only the learner's
		// transcript can request a switch, never a model's paraphrase.
		const focus = spokenHandoff(text);
		if (focus) {
			if (session.dialogue || spokenHandoff(session.userText) === focus) emitEvent(session, { type: "handoff", focus });
			else await sendDelegationText(session, delegationItemId, formatAgentFinalMessage("Use Send to chat in Transcript to switch to an exercise."));
			return;
		}
		session.activeDelegationId = delegationItemId;
		setPhase(session, "working");
		emitEvent(session, { type: "delegated", text });

		const sendCommentary = (commentary: string) => {
			if (session.activeDelegationId !== delegationItemId || session.ended) return;
			void sendDelegationText(session, delegationItemId, commentary, "commentary").catch(() => {});
		};

		try {
			const recordBefore = deps.getChat(session.chatId);
			if (!recordBefore) {
				await sendDelegationText(session, delegationItemId, formatAgentFinalMessage("This session could not be found."));
				return;
			}
			const beforeCount = recordBefore.messages.length;

			if (deps.isRunning(session.chatId)) {
				const steered = await deps.steerChat(session.chatId, text);
				if (steered === "accepted") {
					logLiveDiagnostic(`[live] delegation (${session.chatId}): route=steer`);
					const settled = await followRunningTurn(session.chatId, sendCommentary);
					await sendDelegationText(session, delegationItemId, formatAgentFinalMessage(followedTurnReply(session.chatId, beforeCount, settled)));
					return;
				}
			}

			if (pendingPluginQuestionOf(recordBefore.messages)) {
				const sideResult = await answerViaSideChat(session.chatId, recordBefore, text);
				if (sideResult.text) {
					logLiveDiagnostic(`[live] delegation (${session.chatId}): route=side-question (plugin-pending)`);
					await sendDelegationText(session, delegationItemId, formatAgentFinalMessage(sideResult.text));
					return;
				}
				logLiveDiagnostic(`[live] delegation (${session.chatId}): route=plugin-fallback`);
				const fallbackRecord = {
					...recordBefore,
					liveTranscript: session.transcriptHistory.length > 0 ? session.transcriptHistory : recordBefore.liveTranscript,
				};
				const fallback = buildPendingFallbackPayload(
					fallbackRecord,
					"There is an interactive question card waiting on screen. Answer any clarifying or lesson-plan question using the session context without revealing answers, and remind the learner to complete or dismiss the card on screen.",
					sideResult.error,
				);
				if (fallback.commentary) {
					await sendDelegationText(session, delegationItemId, fallback.commentary, "commentary");
				}
				await sendDelegationText(session, delegationItemId, formatAgentFinalMessage(fallback.finalMessage));
				return;
			}

			const resolution = resolveSpokenInput(recordBefore.messages, text);
			if (resolution.kind === "quiz-unmatched") {
				const sideResult = await answerViaSideChat(session.chatId, recordBefore, text);
				if (sideResult.text) {
					logLiveDiagnostic(`[live] delegation (${session.chatId}): route=side-question (quiz-open)`);
					await sendDelegationText(session, delegationItemId, formatAgentFinalMessage(sideResult.text));
					return;
				}
				logLiveDiagnostic(`[live] delegation (${session.chatId}): route=quiz-fallback`);
				const fallbackRecord = {
					...recordBefore,
					liveTranscript: session.transcriptHistory.length > 0 ? session.transcriptHistory : recordBefore.liveTranscript,
				};
				const fallback = buildPendingFallbackPayload(fallbackRecord, resolution.promptHint, sideResult.error);
				if (fallback.commentary) {
					await sendDelegationText(session, delegationItemId, fallback.commentary, "commentary");
				}
				await sendDelegationText(session, delegationItemId, formatAgentFinalMessage(fallback.finalMessage));
				return;
			}
			const input: ChatInput = resolution.kind === "answer"
				? { type: "answer", toolCallId: resolution.toolCallId, answer: resolution.answer }
				: { type: "text", text };
			logLiveDiagnostic(`[live] delegation (${session.chatId}): route=${resolution.kind === "answer" ? "quiz-answer" : "main-turn"}`);

			const response = await deps.runChatInput(session.chatId, input, { live: true });
			if (!response.ok) {
				const message = await extractErrorFromResponse(response);
				await sendDelegationText(session, delegationItemId, formatAgentFinalMessage(message));
				return;
			}
			if (response.body) {
				await consumeTurnSse(response.body, sendCommentary);
			}
			const settled = await followRunningTurn(session.chatId, sendCommentary);
			await sendDelegationText(session, delegationItemId, formatAgentFinalMessage(followedTurnReply(session.chatId, beforeCount, settled)));
		} catch (error) {
			const message = error instanceof Error ? error.message : "Failed to run the tutor turn.";
			await sendDelegationText(session, delegationItemId, formatAgentFinalMessage(message)).catch(() => {});
		} finally {
			if (session.activeDelegationId === delegationItemId) {
				session.activeDelegationId = undefined;
				if (!session.ended) setPhase(session, session.paused ? "paused" : "listening");
			}
		}
	}

	async function availability(): Promise<LiveAvailability> {
		const route = liveRoute(deps);
		if (route.mode === "openai") {
			return {
				available: Boolean(route.openAIKey), mode: route.mode, voices: OPENAI_LIVE_VOICES, defaultVoice: DEFAULT_OPENAI_LIVE_VOICE,
				...(!route.openAIKey ? { reason: "not_connected" as const } : {}),
			};
		}
		if (route.mode === "endpoint") {
			return { available: true, mode: "endpoint", voices: LIVE_VOICES, defaultVoice: DEFAULT_LIVE_VOICE };
		}
		await deps.refreshCodex().catch(() => {});
		const connected = deps.isCodexConnected();
		return {
			available: connected,
			mode: "codex",
			...(connected ? {} : { reason: "not_connected" as const }),
			voices: LIVE_VOICES,
			defaultVoice: DEFAULT_LIVE_VOICE,
		};
	}

	async function start(params: { chatId: string; sdpOffer: string; voice?: string; mode?: string }): Promise<{ liveId: string; sdpAnswer: string; voice: LiveVoiceId }> {
		const record = deps.getChat(params.chatId);
		if (!record) throw new LiveSessionError(404, "not_found", "Unknown chat");
		if (typeof params.sdpOffer !== "string" || !params.sdpOffer.trim()) {
			throw new LiveSessionError(400, "invalid_offer", "A non-empty WebRTC SDP offer is required.");
		}
		const { mode, openAIKey, endpoint } = confirmLiveRoute(deps, params.mode, LiveSessionError);
		const voices = mode === "openai" ? OPENAI_LIVE_VOICES : LIVE_VOICES;
		const voice = voices.find(v => v.value === params.voice)?.value ?? (mode === "openai" ? DEFAULT_OPENAI_LIVE_VOICE : DEFAULT_LIVE_VOICE);

		if (mode === "codex") {
			await deps.refreshCodex().catch(() => {});
			if (!deps.isCodexConnected()) {
				throw new LiveSessionError(503, "not_connected", "Live Voice requires an active OpenAI Codex connection in Providers.");
			}
		}

		const previous = sessions.get(params.chatId);
		if (previous) await previous.stop();

		const freshRecord = deps.getChat(params.chatId) ?? record;
		const priorTranscript = sanitizeLiveTranscript(freshRecord.liveTranscript, { markFinal: true });
		let maxUserTurn = 0;
		let maxAssistantTurn = 0;
		for (const entry of priorTranscript) {
			if (entry.role === "user" && entry.turn > maxUserTurn) maxUserTurn = entry.turn;
			if (entry.role === "assistant" && entry.turn > maxAssistantTurn) maxAssistantTurn = entry.turn;
		}
		const liveId = randomUUID();
		const sessionContext = extractLiveSessionContext({
			...freshRecord,
			liveTranscript: priorTranscript,
		});
		const customInstructions = deps.getLivePrompt?.()?.trim() || undefined;
		// FORK: whatever a plugin says, the call starts without it rather than not at all.
		let subjectNotes: string | undefined;
		try {
			subjectNotes = (await deps.getLiveContext?.({
				chatId: params.chatId,
				...profileRequest(mode, sessionContext),
			}))?.trim() || undefined;
		}
		catch (error) { logLiveDiagnostic(`[live] plugin notes unavailable (${params.chatId}): ${error instanceof Error ? error.message : String(error)}`); }
		const instructions = buildTutorLiveInstructions({
			sessionTitle: freshRecord.title,
			sessionKind: freshRecord.kind,
			customInstructions,
			subjectNotes,
			...sessionContext,
		});
		const sessionSeed = mode !== "codex"
			? undefined
			: buildTutorLiveSessionSeed({
				sessionTitle: freshRecord.title,
				sessionKind: freshRecord.kind,
				customInstructions,
				subjectNotes,
				...sessionContext,
			});
		const sessionAbort = new AbortController();
		const codexWatcher = mode === "codex" ? deps.watchCodexAbort() : undefined;
		const onCodexAbort = () => { void session.stop("OpenAI Codex connection changed or disconnected."); };
		codexWatcher?.controller.signal.addEventListener("abort", onCodexAbort, { once: true });

		const session: ManagedLiveSession = {
			liveId,
			chatId: params.chatId,
			voice,
			phase: "connecting",
			paused: false,
			ended: false,
			delegationQueue: Promise.resolve(),
			userText: "",
			userFinal: false,
			userTurn: maxUserTurn,
			assistantText: "",
			assistantFinal: false,
			assistantTurn: maxAssistantTurn,
			turnRoles: new Map(),
			started: false,
			connected: false,
			contextSeeded: false,
			lastTranscript: priorTranscript.at(-1),
			transcriptHistory: priorTranscript,
			transcriptDirty: false,
			subscribers: new Set(),
			releaseAbort: () => {
				codexWatcher?.controller.signal.removeEventListener("abort", onCodexAbort);
				codexWatcher?.release();
			},
			stop: async (error?: string) => {
				if (session.ended) return;
				session.ended = true;
				session.endError = error;
				session.dialogue?.clear();
				if (session.detachTimer) { clearTimeout(session.detachTimer); session.detachTimer = undefined; }
				sessionAbort.abort();
				session.releaseAbort?.();
				if (session.transcriptDirty || session.transcriptHistory.some((entry) => !entry.final)) {
					persistTranscript(session, true);
				}
				if (sessions.get(params.chatId) === session) {
					sessions.delete(params.chatId);
				}
				if (error) {
					session.phase = "error";
					emitEvent(session, { type: "error", message: error });
				}
				emitEvent(session, { type: "ended", ...(error ? { error } : {}) });
				session.subscribers.clear();
				await session.transport?.close().catch(() => {});
			},
		};

		const maybeSeedSessionContext = () => {
			if (session.contextSeeded || !sessionSeed || !session.started || !session.connected || session.ended || !session.transport) return;
			session.contextSeeded = true;
			void session.transport.send(buildSessionContextAppend(sessionSeed, "commentary")).catch(() => {});
		};

		const delegate = (id: string, text: string) => {
			session.delegationQueue = session.delegationQueue.then(() => text
				? handleDelegation(session, id, text)
				: sendDelegationText(session, id, "I didn't catch that. Please repeat the last phrase."))
				.catch(() => {});
		};
		if (mode === "openai") {
			session.dialogue = new LiveDialogue((role, text, fresh) => {
				if (fresh) {
					const previous = role === "user" ? session.userText : session.assistantText;
					if (previous) emitTranscript(session, role, previous, true);
					if (role === "user") session.userTurn++;
					else session.assistantTurn++;
				}
				emitTranscript(session, role, text, false);
			}, delegate);
		}
		const onWireEvent = (event: LiveWireEvent) => {
			if (session.ended) return;
			switch (event.type) {
				case "session.started":
					session.started = true;
					logLiveDiagnostic(
						`[live] started (${params.chatId}, remote=${event.session.id}, seedChars=${sessionSeed?.length ?? 0}, seedEstTok=${sessionSeed ? estimateLiveContextTokens(sessionSeed) : 0}, customInstr=${customInstructions?.length ?? 0}, notes=${subjectNotes?.length ?? 0}, plan=${sessionContext.planSummary?.length ?? 0}, recent=${sessionContext.recentTurns?.length ?? 0}, priorVoice=${sessionContext.priorVoiceTurns?.length ?? 0}, active=${sessionContext.activePrompt?.length ?? 0})`,
					);
					maybeSeedSessionContext();
					if (!session.activeDelegationId) setPhase(session, session.paused ? "paused" : "listening");
					break;
				case "speech.delta":
					session.dialogue?.fragment(event);
					break;
				case "speech.request":
					session.dialogue?.request(event.id, event.offset);
					break;
				case "session.closed":
					void session.stop(event.reason === "remote_hangup" || event.reason === "close_requested" ? undefined : "GPT Live ended the session.");
					break;
				case "session.context.appended":
					logLiveDiagnostic(`[live] context-seeded (${params.chatId})`);
					break;
				case "input_audio.paused":
					session.paused = true;
					logLiveDiagnostic(`[live] input-paused (${params.chatId})`);
					setPhase(session, "paused");
					break;
				case "input_audio.resumed":
					session.paused = false;
					logLiveDiagnostic(`[live] input-resumed (${params.chatId})`);
					setPhase(session, session.activeDelegationId ? "working" : "listening");
					break;
				case "input_transcript.added":
					applyTranscriptDelta(session, "user", event.item.text);
					break;
				case "output_transcript.added":
					applyTranscriptDelta(session, "assistant", event.item.text);
					break;
				case "turn.created": {
					session.turnRoles.set(event.turn.id, event.turn.role);
					const activeId = event.turn.role === "user" ? session.activeUserTurnId : session.activeAssistantTurnId;
					const current = event.turn.role === "user" ? session.userText : session.assistantText;
					const isFinal = event.turn.role === "user" ? session.userFinal : session.assistantFinal;
					if (activeId && activeId !== event.turn.id && current && !isFinal) {
						emitTranscript(session, event.turn.role, current, true);
					}
					if (event.turn.role === "user") session.activeUserTurnId = event.turn.id;
					else session.activeAssistantTurnId = event.turn.id;
					if (event.turn.transcript) {
						applyTranscriptDelta(session, event.turn.role, event.turn.transcript);
					}
					break;
				}
				case "turn.delta": {
					const role = session.turnRoles.get(event.turnId);
					if (role) applyTranscriptDelta(session, role, event.delta);
					break;
				}
				case "turn.done":
					if (event.turn.id) {
						session.turnRoles.delete(event.turn.id);
						if (event.turn.role === "user" && session.activeUserTurnId === event.turn.id) session.activeUserTurnId = undefined;
						if (event.turn.role === "assistant" && session.activeAssistantTurnId === event.turn.id) session.activeAssistantTurnId = undefined;
					}
					applyTranscriptFinal(session, event.turn.role, event.turn.transcript);
					break;
				case "delegation.created": {
					const text = event.item.content
						.filter((part) => part.type === "input_text")
						.map((part) => part.text)
						.join("\n")
						.trim();
					if (!text) break;
					delegate(event.item.id, text);
					break;
				}
				case "error":
					void session.stop(event.message);
					break;
				case "session.updated":
				case "output_audio.delta":
				case "unknown":
					break;
			}
		};

		const transport = deps.createTransport({
			sessionId: params.chatId,
			sdpOffer: params.sdpOffer,
			instructions,
			voice,
			endpoint,
			openAIKey,
			getCodexAuth: mode === "codex" ? () => deps.leaseCodexAuth() : undefined,
			signal: sessionAbort.signal,
			onEvent: onWireEvent,
		});
		session.transport = transport;
		sessions.set(params.chatId, session);

		try {
			await transport.connect();
		} catch (error) {
			await session.stop();
			if (error instanceof LiveSignalingError) {
				throw new LiveSessionError(error.status >= 400 && error.status < 600 ? 502 : 500, "signaling_failed", error.message);
			}
			throw new LiveSessionError(502, "connect_failed", error instanceof Error ? error.message : "Failed to connect Live Voice.");
		}
		if (session.ended) throw new LiveSessionError(502, "connect_failed", session.endError ?? "Live Voice ended during setup.");
		session.connected = true;
		maybeSeedSessionContext();
		const sdpAnswer = transport.sdpAnswer;
		if (!sdpAnswer) {
			await session.stop();
			throw new LiveSessionError(502, "missing_answer", "Live Voice signaling did not return an SDP answer.");
		}

		session.detachTimer = setTimeout(() => {
			if (session.subscribers.size === 0) void session.stop();
		}, Math.max(detachGraceMs, 10_000));
		session.detachTimer.unref?.();

		if (session.phase === "connecting") setPhase(session, session.paused ? "paused" : "listening");
		return { liveId, sdpAnswer, voice };
	}

	function subscribe(chatId: string, liveId: string): ReadableStream<Uint8Array> | null {
		const session = sessions.get(chatId);
		if (!session || session.liveId !== liveId) return null;

		const encoder = new TextEncoder();
		let listener: ((event: LiveClientEvent) => void) | undefined;
		let heartbeat: ReturnType<typeof setInterval> | undefined;

		return new ReadableStream<Uint8Array>({
			start(controller) {
				if (session.detachTimer) {
					clearTimeout(session.detachTimer);
					session.detachTimer = undefined;
				}
				const send = (event: LiveClientEvent) => {
					try {
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
						if (event.type === "ended") {
							clearInterval(heartbeat);
							controller.close();
						}
					} catch { /* stream already closed */ }
				};
				listener = send;
				session.subscribers.add(send);
				send({ type: "phase", phase: session.phase });
				for (const entry of session.transcriptHistory) {
					send({ type: "transcript", entry });
				}
				if (session.ended) {
					send({ type: "ended", ...(session.endError ? { error: session.endError } : {}) });
					return;
				}
				heartbeat = setInterval(() => {
					try { controller.enqueue(encoder.encode(": ping\n\n")); } catch { /* closed */ }
				}, HEARTBEAT_MS);
				heartbeat.unref?.();
			},
			cancel() {
				clearInterval(heartbeat);
				if (listener) session.subscribers.delete(listener);
				if (session.subscribers.size === 0 && !session.ended) {
					session.detachTimer = setTimeout(() => {
						if (session.subscribers.size === 0 && !session.ended) {
							void session.stop();
						}
					}, detachGraceMs);
					session.detachTimer.unref?.();
				}
			},
		});
	}

	async function setPaused(chatId: string, liveId: string | undefined, paused: boolean): Promise<boolean> {
		const session = sessions.get(chatId);
		if (!session || session.ended || !session.transport) return false;
		if (liveId && session.liveId !== liveId) return false;
		try {
			await session.transport.send(session.dialogue ? { type: paused ? "session.input_audio.mute" : "session.input_audio.unmute" }
				: paused ? buildInputAudioPause() : buildInputAudioResume());
		} catch {
			return false;
		}
		session.paused = paused;
		setPhase(session, paused ? "paused" : (session.activeDelegationId ? "working" : "listening"));
		return true;
	}

	function getTranscript(chatId: string): LiveTranscriptEntry[] | null {
		const active = sessions.get(chatId);
		if (active) return [...active.transcriptHistory];
		const record = deps.getChat(chatId);
		if (!record) return null;
		return sanitizeLiveTranscript(record.liveTranscript, { markFinal: true });
	}

	function clearTranscript(chatId: string): boolean {
		const active = sessions.get(chatId);
		if (active) {
			active.dialogue?.clear();
			active.transcriptHistory = [];
			active.lastTranscript = undefined;
			active.userText = "";
			active.userFinal = false;
			active.userTurn = 0;
			active.assistantText = "";
			active.assistantFinal = false;
			active.assistantTurn = 0;
			active.activeUserTurnId = undefined;
			active.activeAssistantTurnId = undefined;
			active.transcriptDirty = false;
		}
		const exists = active !== undefined || deps.getChat(chatId) !== null;
		if (!exists) return false;
		deps.saveLiveTranscript?.(chatId, []);
		return true;
	}

	async function stop(chatId: string, liveId?: string): Promise<boolean> {
		const session = sessions.get(chatId);
		if (!session) return false;
		if (liveId && session.liveId !== liveId) return false;
		await session.stop();
		return true;
	}

	function activeLiveId(chatId: string): string | undefined {
		return sessions.get(chatId)?.liveId;
	}

	return { availability, start, subscribe, setPaused, getTranscript, clearTranscript, stop, activeLiveId };
}

const REGISTRY_KEY = Symbol.for("lh.live.sessionManager");

function defaultDeps(): LiveSessionDeps {
	return {
		getChat: (chatId) => stores.chatStore.getChat(chatId),
		saveLiveTranscript: (chatId, entries) => {
			stores.chatStore.updateLiveTranscript(chatId, () => entries);
		},
		runChatInput: (chatId, input, options) => handleChatInput(chatId, input, undefined, undefined, undefined, options),
		askSideQuestion: (chatId, text, anchorMessageId) => {
			const livePrompt = effectiveSettings().agent.livePrompt?.trim();
			const extraInstructions = [
				"## Live Voice delivery",
				"This question was spoken in Live Voice. Reply concisely in 2-4 natural spoken sentences without markdown tables, code fences, or long lists so it reads cleanly aloud.",
				...(livePrompt ? [`User Live Voice preferences:\n${livePrompt}`] : []),
			].join("\n\n");
			return sideChats.ask(chatId, {
				anchor: { messageId: anchorMessageId, partId: `${anchorMessageId}-t0`, blockIndex: 0, blockText: "" },
				text,
				quotes: [],
			}, { extraInstructions });
		},
		getLivePrompt: () => effectiveSettings().agent.livePrompt ?? undefined,
		getLiveContext: async input => gatherLiveContext(await getPluginHost(), input),
		steerChat: (chatId, text) => prepareAndSteerChat(chatId, { type: "steer", id: `steer_${randomUUID()}`, text }),
		isRunning: (chatId) => isTurnRunning(chatId),
		getRunningTurn: (chatId) => runningTurn(chatId),
		getEndpoint: () => resolveLiveEndpointConfig(),
		getOpenAI: selectedOpenAI,
		refreshCodex: () => refreshSubscriptionModels(),
		isCodexConnected: () => nativeSubscriptionConnected("openai-codex"),
		leaseCodexAuth: async () => {
			await refreshSubscriptionModels();
			const model = nativeSubscriptionModels().find((m) => m.provider === "openai-codex-subscription");
			if (!model) throw new LiveSessionError(503, "not_connected", "OpenAI Codex connection is unavailable. Reconnect in Providers.");
			const scope = subscriptionScope("openai-codex", model.id);
			const auth = await subscriptionLease(scope, false);
			if (!auth.apiKey) throw new LiveSessionError(503, "not_connected", "OpenAI Codex authorization could not be leased. Reconnect in Providers.");
			return {
				accessToken: auth.apiKey,
				accountId: extractAccountIdFromJwt(auth.apiKey),
			};
		},
		watchCodexAbort: () => subscriptionAbortController("openai-codex", false),
		createTransport: (options) => new LiveTransport(options),
	};
}

export function liveSessionManager(): LiveSessionManager {
	const g = globalThis as typeof globalThis & { [REGISTRY_KEY]?: LiveSessionManager };
	return (g[REGISTRY_KEY] ??= createLiveSessionManager(defaultDeps()));
}

export async function liveAvailabilityResponse(): Promise<Response> {
	return Response.json(await liveSessionManager().availability());
}

export async function handleLiveStartRequest(chatId: string, request: Request): Promise<Response> {
	let body: { sdpOffer?: unknown; voice?: unknown; mode?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	try {
		const result = await liveSessionManager().start({
			chatId,
			sdpOffer: typeof body.sdpOffer === "string" ? body.sdpOffer : "",
			voice: typeof body.voice === "string" ? body.voice : undefined,
			mode: typeof body.mode === "string" ? body.mode : undefined,
		});
		return Response.json(result);
	} catch (error) {
		if (error instanceof LiveSessionError) {
			if (error.status >= 500) {
				console.error(`[live] start failed (${chatId}, ${error.status}, ${error.code}): ${error.message}`);
			}
			return Response.json({ error: error.message, code: error.code }, { status: error.status });
		}
		const message = error instanceof Error ? error.message : String(error);
		console.error(`[live] start failed (${chatId}, 500, unexpected): ${message}`);
		return Response.json({ error: "Live Voice failed to start." }, { status: 500 });
	}
}

function profileRequest(mode: LiveAvailability["mode"], snapshot: ReturnType<typeof extractLiveSessionContext>) {
	return mode === "openai" && !snapshot.activePrompt && !snapshot.hasPendingQuestion ? { profile: true as const } : {};
}

/** Read the same bounded subject note a new call would use, without
 * connecting, refreshing credentials or exposing other plugins' prompts. */
export async function handleLivePreviewRequest(chatId: string, plugin: string): Promise<Response> {
	const host = await getPluginHost();
	const record = stores.chatStore.getChat(chatId);
	if (!record) return Response.json({ error: "Unknown lesson" }, { status: 404 });
	const mode = liveRoute(defaultDeps()).mode;
	const snapshot = extractLiveSessionContext(record);
	const input = { chatId, ...profileRequest(mode, snapshot) };
	const note = await livePluginNote(host, plugin, input);
	return Response.json({
		mode, active: !!liveSessionManager().activeLiveId(chatId),
		pending: !!snapshot.activePrompt || snapshot.hasPendingQuestion,
		plan: !!snapshot.planSummary, recent: !!snapshot.recentTurns, priorVoice: !!snapshot.priorVoiceTurns,
		note: note ?? null,
	}, { headers: { "Cache-Control": "no-store" } });
}

/** Reserve one voice request. An open card takes precedence over practice;
 * the answer's normal admission path will consume the reservation instead. */
export async function handleLiveHandoffRequest(chatId: string, request: Request): Promise<Response> {
	const body = await request.json().catch(() => null) as { focus?: unknown; send?: unknown; cancel?: unknown } | null;
	const store = stores.chatStore;
	const record = store.getChat(chatId);
	const fail = (error: string, status = 409) => Response.json({ error }, { status });
	if (!record) return fail("Unknown lesson.", 404);
	if (!body || Object.keys(body).length !== 1) return fail("Choose one handoff action.", 400);
	const changed = () => emit("record-changed", { chatId });
	let pending = record.liveHandoff;
	if (typeof body.cancel === "string") {
		if (!pending || !store.setLiveHandoff(chatId, body.cancel, undefined)) return fail("This request is no longer queued.");
		changed();
		return Response.json({ status: "cancelled" });
	}
	if (liveSessionManager().activeLiveId(chatId)) return fail("End Live in this lesson before handing off.");
	if (typeof body.focus === "string" && Object.hasOwn(livePractice, body.focus)) {
		const history = record.liveTranscript ?? [];
		const user = history.findLast(entry => entry.role === "user");
		if (!user) return fail("Speak in this lesson first.");
		if (pending) return fail("This lesson already has a queued practice request.");
		pending = { id: randomUUID(), focus: body.focus as LiveFocus, user: user.turn, assistant: history.findLast(entry => entry.role === "assistant")?.turn ?? 0 };
		if (!store.setLiveHandoff(chatId, undefined, pending)) return fail("The lesson changed. Try again.");
		changed();
	} else if (!pending || body.send !== pending.id) return fail("No matching queued request.", 400);
	const queued = () => stores.chatStore.getChat(chatId)?.liveHandoff?.id === pending.id;
	if (isTurnRunning(chatId) || compactionInFlight(chatId) || hasUnresolvedQuestion(record.messages) || activeProblemOf(record.messages)) {
		return Response.json({ status: "queued", pending });
	}
	const result = await handleChatInput(chatId, { type: "text", text: handoffPrompt(pending.focus) }, undefined, undefined, undefined, { handoffId: pending.id });
	if (!result.ok) return queued()
		? Response.json({ status: "queued", pending, error: "Could not start practice yet. Finish the current task or try again." })
		: fail("This request is no longer queued. Check the lesson.");
	return Response.json({ status: "sent" });
}

export function handleLiveEventsRequest(chatId: string, request: Request): Response {
	const params = new URL(request.url).searchParams;
	if (params.get("view") === "handoff") {
		const record = stores.chatStore.getChat(chatId);
		return record ? Response.json({ pending: record.liveHandoff }, { headers: { "Cache-Control": "no-store" } })
			: Response.json({ error: "Unknown lesson" }, { status: 404 });
	}
	const liveId = params.get("liveId")?.trim() ?? "";
	if (!liveId) {
		const manager = liveSessionManager();
		const transcript = manager.getTranscript(chatId);
		if (transcript === null) return Response.json({ error: "Unknown chat" }, { status: 404 });
		const activeId = manager.activeLiveId(chatId);
		const pending = stores.chatStore.getChat(chatId)?.liveHandoff;
		return Response.json({ transcript, ...(pending ? { pending } : {}), ...(activeId ? { activeLiveId: activeId } : {}) }, { headers: { "Cache-Control": "no-store" } });
	}
	const stream = liveSessionManager().subscribe(chatId, liveId);
	if (!stream) return Response.json({ error: "Live session not found" }, { status: 404 });
	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			"X-Accel-Buffering": "no",
		},
	});
}

export async function handleLivePauseRequest(chatId: string, request: Request): Promise<Response> {
	let body: { liveId?: unknown; paused?: unknown };
	try {
		body = (await request.json()) as { liveId?: unknown; paused?: unknown };
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (typeof body.paused !== "boolean") {
		return Response.json({ error: "paused boolean is required" }, { status: 400 });
	}
	const liveId = typeof body.liveId === "string" && body.liveId.trim() ? body.liveId.trim() : undefined;
	const ok = await liveSessionManager().setPaused(chatId, liveId, body.paused);
	if (!ok) return Response.json({ error: "Live session not found" }, { status: 404 });
	return Response.json({ ok: true, paused: body.paused });
}

export async function handleLiveStopRequest(chatId: string, request: Request): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const liveId = params.get("liveId")?.trim() || undefined;
	const clear = params.get("clearTranscript") === "1" || params.get("clearTranscript") === "true";
	const manager = liveSessionManager();
	if (liveId || !clear) {
		await manager.stop(chatId, liveId);
	}
	if (clear) {
		if (manager.activeLiveId(chatId) || stores.chatStore.getChat(chatId)?.liveHandoff) {
			return Response.json({ error: "End Live and resolve queued practice before clearing." }, { status: 409 });
		}
		manager.clearTranscript(chatId);
		emit("record-changed", { chatId });
	}
	return Response.json({ ok: true });
}
