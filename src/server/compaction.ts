/**
 * THE COMPACTION SERVICE (owner round 14, 2026-10-05): the trigger
 * plumbing around core/compaction's pure cuts and markers.
 *
 * TOPOLOGY (why this is simple): question and problem poses TERMINATE
 * their runs, so the "user is thinking" pause is always a BETWEEN-RUNS
 * window. Compaction therefore never touches a live run:
 *
 *   - SETTLE KICK — a turn settles (onFinish, after persist) and the
 *     projected context is over threshold: the summary starts NOW, in
 *     the background, while the learner reads/answers — usually done
 *     long before the next input arrives.
 *   - TURN-START GATE — every turn (client POST or wake) awaits any
 *     in-flight compaction for its chat BEFORE appends or beginTurn;
 *     if the record is STILL over threshold (cold sessions, kicks that
 *     lost their engine), compaction runs synchronously inside the
 *     request. Structurally gated: nothing model-facing for the chat
 *     interleaves with a running compaction (owner ruling — minimal
 *     surface for anything to go wrong).
 *   - OVERFLOW RECOVERY — a run that dies on context length needs no
 *     special path: the next turn's gate compacts and the fresh run
 *     starts small.
 *
 * The summary is written by the session's OWN conversation model (owner
 * ruling) via the zero-tool one-shot sub-agent seam; its usage lands in
 * the chat's append-only turns log (the money channel) keyed by the
 * marker's id.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import {
	activeCompactionOf,
	buildCompactionPrompt,
	compactionCutIndex,
	estimateContextTokens,
	estimateTokens,
	newArchiveMarker,
	newCompactionMarker,
	planTreeToText,
	serializeForSummary,
	toLlmMessages,
	type CompactionDetails,
	type ChatRecord,
	type LhMessage,
	type LhMarkerMessage,
} from "../core/index.ts";
import { extendedCodex, promptBudget } from "../core/compaction.ts";
import { ARCHIVE_MAX_FRAMES, archiveBudgetTokens, archiveMarkerContent, archiveRefOf, archiveStartLabel, archiveSummaryOf, archiveTokens, type ArchiveRef } from "../core/archive.ts";
import { toArchiveMessages } from "../core/archive-messages.ts";
import { COMPACTED_HISTORY_HEADER } from "../core/contracts/chat.ts";
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { PiEngine } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { ANTIGRAVITY_PROVIDER } from "../agent/antigravity/constants.ts";
import { newArchiveId, pruneChatArchives, writeChatArchive } from "../store/chat-archives.ts";
import type { PageRenderer } from "./snapcompact.ts";
import { isTurnRunning } from "./turn-liveness.ts";

/** The summarizer's system prompt — server-owned operational framing,
 *  not model-facing doctrine (buildCompactionPrompt carries the shape). */
const SUMMARIZER_SYSTEM_PROMPT =
	"You are the session-compaction summarizer for a tutoring agent. You receive the transcript span to summarize and write exactly the summary the instructions demand — nothing else, no preamble, no meta-commentary.";

/** The one-shot summary call: zero tools, one turn, text out. The engine
 *  is the chat's own conversation engine (owner ruling: the session's
 *  model writes its own summary). Injectable for tests. */
export type Summarizer = (prompt: string, engine: PiEngine) => Promise<{ summary: string; usage: Usage }>;

/** The production summarizer over the sub-agent seam. */
async function subagentSummarizer(prompt: string, engine: PiEngine): Promise<{ summary: string; usage: Usage }> {
	let usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const { text, newMessages } = await runSubagent([], {
		// The engine override is always present (the chat's own conversation
		// engine — owner ruling), so the role label never resolves an
		// engine; "researcher" is the least-wrong existing ModelRole label
		// for a one-shot text job (the cast documents the dead path).
		role: "researcher" as never,
		prompt,
		engine,
		systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
		// Operational work for the foreground conversation, not a worker task.
		bypassWorkerRequestAdmission: true,
		onUsage: (u) => {
			usage = u;
		},
	});
	// A provider-declared incomplete response is not a usable checkpoint,
	// even when it contains nonempty text. Match Pi's compaction failure
	// semantics: leave the existing history and prior summary untouched.
	if (newMessages.some((message) => message.role === "assistant" && message.stopReason === "length")) {
		throw new Error("Compaction summary hit the output limit and is incomplete");
	}
	return { summary: text, usage };
}

/** Everything the service needs from its host (chat-handler wires the
 *  production versions; tests inject). */
export interface CompactionDeps {
	/** Eligibility only for NEW runs; structural waits still apply. */
	canStart?: () => boolean;
	chatStore: ChatStore;
	/** The chat's conversation engine — also the summarizer's. */
	engine: PiEngine;
	/** provider:id of the engine (usage + marker provenance). */
	modelId: string;
	/** The session kind (summarizer wording: tutor vs practice). */
	kind: "teach" | "practice" | "probe";
	/** The effective trigger threshold, RESOLVED by the caller:
	 *  min(settings threshold, contextWindow − reserve) — the owner's
	 *  effective-trigger ruling. The catalog window lookup is the
	 *  caller's (chat-handler has the model id at hand). */
	thresholdTokens: number;
	/** Opt-in reasoning accounting; absent/false uses the original heuristic. */
	includeReasoning?: boolean;
	/** The composed system prompt's token estimate (chars/4) — the
	 *  projection the provider actually receives starts with it. */
	systemPromptTokens: number;
	/** Trigger against a prospective request without recording/summarizing
	 * its new cargo. The cut and summary still use only saved history. */
	projectMessages?: (record: ChatRecord) => readonly LhMessage[];
	/** Injectable summarizer (tests); default = the sub-agent one-shot. */
	summarize?: Summarizer;
	/** FORK: draws the old part as page images (server/snapcompact.ts). Absent = summaries only,
	 *  exactly as before. A failure of any kind falls back to the summary too. */
	renderPages?: PageRenderer;
}

// ─── the registry (module-global on globalThis, jobs.ts's pattern) ─────────

interface CompactionState {
	inFlight: Map<string, Promise<void>>;
}
const g = globalThis as typeof globalThis & { __lhCompaction?: CompactionState };
function state(): CompactionState {
	return (g.__lhCompaction ??= { inFlight: new Map() });
}

/** Is a compaction running for this chat? (The client status event's
 *  server-side twin — tests and the SSE emitter read it.) */
export function compactionInFlight(chatId: string): boolean {
	return state().inFlight.has(chatId);
}

/** Await any in-flight compaction for the chat — the structural gate
 *  every model interaction for the chat passes through. */
export async function awaitCompaction(chatId: string): Promise<void> {
	const running = state().inFlight.get(chatId);
	if (running) await running;
}

// ─── the effective threshold (owner ruling: min(setting, window − reserve)) ─

/** Resolve the effective trigger. Unknown window → the setting alone
 *  (honest: no fake window — the catalog-index precedent). */
export function effectiveThresholdTokens(settingTokens: number | undefined, contextWindowTokens: number | undefined, model?: PiEngine["model"]): number {
	const setting = settingTokens ?? 150_000;
	if (contextWindowTokens === undefined) return setting;
	// Preserve the compactor's 16,384-token cushion even on models whose reply
	// cap is smaller. Only the extended Codex route needs its full reserve.
	return Math.min(setting, promptBudget(contextWindowTokens, model && extendedCodex(model) ? model : undefined));
}

// ─── the estimate over the ACTIVE projection ────────────────────────────────

/** The projected context estimate: what the next LLM call would carry.
 *  THE TRIGGER LAW (pi's, verified 2026-10-05): anchor on the last
 *  assistant message's provider-reported usage — it already counted
 *  the system prompt, tool declarations, and the provider's own
 *  tokenizer — and chars/4-estimate ONLY messages appended after it.
 *  estimateContextTokens refuses anchors that predate a compaction
 *  marker (that usage described context the next request will NOT
 *  carry), so the fallback path runs the plain heuristic over the
 *  CUT-HONORED projection (never the dropped span) plus the additive
 *  prompt term the anchor would have covered. Supplying a model opts into
 *  reasoning-aware estimates; the service supplies it only when enabled. */
export function projectedContextTokens(messages: readonly LhMessage[], systemPromptTokens: number, model?: PiEngine["model"], density = 1, imageInput = true): number {
	const est = estimateContextTokens(messages, model);
	// FORK: only what the provider has not counted yet is scaled (see estimateDensity).
	if (est.lastUsageIndex !== null) return est.usageTokens + Math.ceil(est.trailingTokens * density);
	// FORK: the archived pages of the active marker are not in the record. They are priced as the
	// renderer priced them. A copy of the history that already carries them (a request being
	// checked) is estimated without them, so they are not counted twice.
	const active = activeCompactionOf(messages);
	const archive = active ? archiveRefOf(active.details) : undefined;
	const bare = active?.lhArchive ? messages.map((message) => (message === active ? { ...active, lhArchive: undefined } : message)) : messages;
	const unanchored = estimateTokens(toLlmMessages(bare as readonly AgentMessage[]) as unknown as readonly LhMessage[], model) + systemPromptTokens;
	// Right after a compaction the upstream estimate stands: scaling it could cross a small
	// threshold again before the next reply gives a real count. A session with no reply yet
	// has nothing but the estimate, so there it is scaled.
	return (messages.some((message) => message.role === "assistant") ? unanchored : Math.ceil(unanchored * density)) + archiveTokens(archive, imageInput);
}

/** FORK: how many times denser than four characters a token the request model's tokenizer
 *  is for text the provider has not counted yet. The estimate above assumes four characters
 *  a token. Claude's current tokenizer gave 3.2 for plain English words and under 2 for
 *  lesson text with JSON and Japanese (measured 2026-12-08: a message estimated at 404k
 *  tokens was billed as 517k). With a threshold near a large window that gap decides
 *  whether a long paste is summarised first or overflows, so it is counted double there.
 *  Other tokenizers keep the upstream estimate. */
export function estimateDensity(model: { api?: string } | undefined): number {
	return model?.api === "anthropic-messages" ? 2 : 1;
}

/** FORK: whether the model takes images, so it can read archived pages. */
export function readsImages(model: { input?: readonly string[] } | undefined): boolean {
	return model?.input?.includes("image") ?? false;
}

// ─── the compaction run ─────────────────────────────────────────────────────

/** What one compaction run knows before it writes anything. */
interface CompactionRun {
	messages: readonly LhMessage[];
	record: ChatRecord;
	cut: number;
	tokensBefore: number;
	previous: ReturnType<typeof activeCompactionOf>;
	prevKept: number;
}

/** Where a summary of the part before the cut starts, and the summary that already covers what
 *  comes before that. The previous kept boundary for an ordinary marker; the first archived
 *  message for an archive marker (its pages are about to leave the model's view, so the
 *  summary must take them in, with the summary of whatever lay before the pages). */
function summaryBase(messages: readonly LhMessage[], previous: CompactionRun["previous"], prevKept: number): { start: number; prior: string | null } {
	if (!previous) return { start: 0, prior: null };
	const archive = archiveRefOf(previous.details);
	if (archive) {
		const first = messages.findIndex((m) => m.id === archive.firstMessageId);
		if (first >= 0) return { start: first, prior: archiveSummaryOf(previous.content) };
	}
	return prevKept > 0 ? { start: prevKept, prior: previous.content } : { start: 0, prior: null };
}

/** An old image archive can expand to more text than the entire prompt
 * window. Carry a running summary, never a partial marker on disk. */
async function summarizeSpan(deps: CompactionDeps, run: CompactionRun, span: readonly LhMessage[], priorSummary: string | null) {
	// The separately supplied prior summary replaces all summary markers
	// in this span. Without a resolved prior boundary, retain the existing
	// legacy fallback rather than silently discarding summary-only context.
	// An archive marker's own text only says its pages are missing: never part of a summary input.
	const summaryMessages = span.filter((m) => m.role !== "custom" || m.customType !== "compaction" || (!priorSummary && !archiveRefOf(m.details)));
	const summarize = deps.summarize ?? subagentSummarizer;
	const { model } = deps.engine;
	const frame = buildCompactionPrompt({ spanText: "", planTreeText: planTreeToText(run.record.tree, run.messages), kind: deps.kind });
	const prefix = () => priorSummary ? `${frame}[SYSTEM NOTE — prior compaction summary, still authoritative where not superseded]\n${priorSummary}\n\n` : frame;
	const usage: Usage[] = [];
	async function submit(text: string) {
		const result = await summarize(prefix() + text, deps.engine);
		usage.push(result.usage);
		priorSummary = result.summary.trim();
		if (!priorSummary && extendedCodex(model)) throw new Error("Compaction returned an empty summary");
	}
	if (!extendedCodex(model)) {
		await submit(serializeForSummary(summaryMessages));
	} else {
		// UTF-8 bytes bound byte-level BPE tokens even for dense Japanese or
		// JSON. Leave room for server framing. Do not expand a whole archive
		// into one oversized string just to discover that it cannot fit.
		const budget = promptBudget(model.contextWindow, model) - Buffer.byteLength(SUMMARIZER_SYSTEM_PROMPT) - 512;
		let room = budget - Buffer.byteLength(prefix());
		let batch: string[] = [];
		for (const message of summaryMessages) {
			let line = serializeForSummary([message]);
			if (!line) continue;
			let bytes = Buffer.byteLength(line);
			if (batch.length && bytes + 2 > room) {
				await submit(batch.join("\n\n"));
				batch = [];
				room = budget - Buffer.byteLength(prefix());
			}
			// An individual long paste can itself exceed the budget. Split only
			// that record and keep UTF-16 pairs together.
			while (bytes > room) {
				if (room < 8) throw new Error("The compaction instructions and previous summary exceed the Codex input limit");
				let end = Math.floor(room / 3); // at most three UTF-8 bytes per UTF-16 unit
				if (/[\uD800-\uDBFF]/u.test(line[end - 1]!)) end--;
				const part = line.slice(0, end);
				await submit(part);
				bytes -= Buffer.byteLength(part);
				line = line.slice(end);
				room = budget - Buffer.byteLength(prefix());
			}
			room -= bytes + (batch.length ? 2 : 0);
			batch.push(line);
		}
		if (batch.length) await submit(batch.join("\n\n"));
	}
	return { summary: priorSummary ?? "", usage };
}

/** Write the marker where the summarized chat ended, so the result matches compacting first and
 *  acting after (#518), then the usage of the summary call, if there was one, and notify. */
function commitMarker(deps: CompactionDeps, chatId: string, current: ChatRecord, end: number, marker: LhMarkerMessage, at: string, usage: Usage[]): void {
	deps.chatStore.saveMessages(chatId, [...current.messages.slice(0, end), marker, ...current.messages.slice(end)]);
	// The money channel: the summary is a real model call on the
	// session's own engine — its usage keys to the marker (provenance:
	// the transcript shows the compaction divider at the marker).
	if (usage.length) {
		deps.chatStore.appendTurnUsage(chatId, {
			id: crypto.randomUUID(),
			messageId: marker.id,
			at,
			model: deps.modelId,
			steps: usage.map(step => ({
				inputTokens: step.input,
				outputTokens: step.output,
				cacheReadTokens: step.cacheRead,
				cacheWriteTokens: step.cacheWrite,
				cacheWrite1hTokens: step.cacheWrite1h ?? 0,
				reasoningTokens: step.reasoning ?? 0,
			})),
		});
	}
	// Notify-then-fetch: the record gained the marker (the client's
	// dividers appear) and the status event ends the send gate.
	emit("record-changed", { chatId });
}

/** One clear line when archiving was not used and the summary takes over. */
function archiveFallback(chatId: string, why: string): false {
	console.warn(`[chat ${chatId}] snapcompact: ${why} — summarizing instead`);
	return false;
}

/**
 * FORK: keep the old part as page images. Returns true when the marker was written, false when
 * nothing was changed and the caller should summarize as before. Never throws for a renderer
 * or storage problem: those fall back.
 *
 * The whole span before the kept tail is read from the record again every time (old pages are
 * never carried forward). If it needs more than the budget (a share of the threshold, and at
 * most ARCHIVE_MAX_FRAMES pages) the renderer draws the newest part that fits and the older
 * part is covered by the usual summary of just that part.
 */
async function compactToPages(deps: CompactionDeps, chatId: string, run: CompactionRun, render: PageRenderer): Promise<boolean> {
	const { model } = deps.engine;
	if (!readsImages(model)) return archiveFallback(chatId, "the conversation model cannot read images");
	const { messages, cut } = run;
	const source = toArchiveMessages(messages.slice(0, cut));
	if (source.messages.length === 0) return archiveFallback(chatId, "nothing before the cut can be printed");

	let rendered;
	try {
		rendered = await render({
			messages: source.messages,
			model: { api: model.api, provider: model.provider, id: model.id },
			maxFrames: ARCHIVE_MAX_FRAMES,
			maxTokens: archiveBudgetTokens(deps.thresholdTokens),
		});
	} catch (err) {
		return archiveFallback(chatId, `the page renderer failed (${err instanceof Error ? err.message : String(err)})`);
	}
	if (rendered.frames.length === 0 || rendered.from >= source.messages.length) return archiveFallback(chatId, "the page renderer drew no pages");
	const firstIndex = source.sources[rendered.from]!;
	const lastIndex = source.sources[source.messages.length - 1]!;

	// The part older than the pages, if the pages did not take everything: summarized as before.
	let summary: string | null = null;
	let usage: Usage[] = [];
	if (firstIndex > 0) {
		const base = summaryBase(messages, run.previous, run.prevKept);
		// The old summary already covers all of it. Its header said "history compacted"; the marker has its own.
		if (firstIndex <= base.start) summary = base.prior?.startsWith(COMPACTED_HISTORY_HEADER) ? base.prior.slice(COMPACTED_HISTORY_HEADER.length).trim() : base.prior;
		else {
			try {
				const result = await summarizeSpan(deps, run, messages.slice(base.start, firstIndex), base.prior);
				summary = result.summary;
				usage = result.usage;
			} catch (err) {
				// A failed multi-call fold must not dispatch the same prefix twice.
				if (extendedCodex(model)) throw err;
				return archiveFallback(chatId, `the summary of the part before the pages failed (${err instanceof Error ? err.message : String(err)})`);
			}
			if (!summary) return archiveFallback(chatId, "the summary of the part before the pages was empty");
		}
	}

	const archiveId = newArchiveId();
	const startsAt = archiveStartLabel(messages[firstIndex]!.timestamp);
	const ref: ArchiveRef = {
		id: archiveId,
		frames: rendered.frames.length,
		tokens: rendered.frames.reduce((sum, frame) => sum + frame.tokens, 0),
		chars: rendered.chars,
		firstMessageId: messages[firstIndex]!.id,
		lastMessageId: messages[lastIndex]!.id,
		...(startsAt ? { startsAt } : {}),
		model: deps.modelId,
	};
	const details: CompactionDetails & { archive: ArchiveRef } = {
		firstKeptMessageId: messages[cut]!.id,
		tokensBefore: run.tokensBefore,
		model: deps.modelId,
		at: new Date().toISOString(),
		archive: ref,
	};
	const marker = newArchiveMarker(archiveMarkerContent(ref, summary), details);
	// Re-read: the learner may skip or toggle while the pages are drawn. No await from here to the
	// save, so a chat deleted meanwhile leaves no archive behind.
	const current = deps.chatStore.getChat(chatId);
	if (!current) throw new Error(`Chat not found: ${chatId}`);
	try {
		writeChatArchive(chatId, { version: 1, id: archiveId, createdAt: details.at, frames: rendered.frames, text: rendered.text });
	} catch (err) {
		return archiveFallback(chatId, `the archive could not be stored (${err instanceof Error ? err.message : String(err)})`);
	}
	commitMarker(deps, chatId, current, messages.length, marker, details.at, usage);
	pruneChatArchives(chatId, archiveId); // an older marker's pages are never read again
	console.info(
		`[chat ${chatId}] compaction archived ${ref.frames} pages (${ref.tokens} tokens, ${ref.chars} characters)` +
			`${firstIndex > 0 ? `; the part before them was summarized` : ""}`,
	);
	return true;
}

/** The summary: the compaction as it always was. */
async function compactToSummary(deps: CompactionDeps, chatId: string, run: CompactionRun): Promise<void> {
	const { messages, cut } = run;
	const { start: spanStart, prior: priorSummary } = summaryBase(messages, run.previous, run.prevKept);
	const { summary: trimmed, usage } = await summarizeSpan(deps, run, messages.slice(spanStart, cut), priorSummary);
	if (!trimmed) return; // an empty summary is a refusal artifact — leave the record honest

	const firstKept = messages[cut]!;
	const details: CompactionDetails = {
		firstKeptMessageId: firstKept.id,
		tokensBefore: run.tokensBefore,
		model: deps.modelId,
		at: new Date().toISOString(),
	};
	const marker = newCompactionMarker(trimmed, details);
	// Re-read: the learner may skip or toggle while the summary runs.
	// The marker goes where the summarized chat ended, so the result
	// matches compacting first and acting after (#518).
	const current = deps.chatStore.getChat(chatId);
	if (!current) throw new Error(`Chat not found: ${chatId}`);
	commitMarker(deps, chatId, current, messages.length, marker, details.at, usage);
}

/** Run one compaction for the chat (the registry mutex is HELD by the
 *  caller — ensureCompacted). Reads the record fresh, cuts, then keeps the old part as
 *  page images when a renderer is configured and answers, else summarizes it; inserts the
 *  marker after the summarized messages, records usage, notifies. Never throws upward past
 *  the registry cleanup. */
async function compact(deps: CompactionDeps, chatId: string): Promise<void> {
	// The actual start seam, shared by preflight, background, and manual
	// callers. An earlier request check is insufficient: a competing answer
	// may claim ownership while ensureCompacted awaits the structural gate.
	// There is no await between this check and starting the summary; an
	// already-running compaction is still awaited by every preflight.
	if (isTurnRunning(chatId)) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	const messages = record.messages;
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	const tokensBefore = projectedContextTokens(deps.projectMessages?.(record) ?? messages, deps.systemPromptTokens, model, estimateDensity(deps.engine.model), readsImages(deps.engine.model));
	if (tokensBefore <= deps.thresholdTokens) return; // settled beneath while we waited

	const cut = compactionCutIndex(messages, undefined, model);
	if (cut <= 0 || cut >= messages.length) return; // no history can be dropped

	// The previous compaction's kept boundary (chained compactions
	// summarize the old summary + what rode after it).
	const previous = activeCompactionOf(messages);
	const prevKept = previous ? messages.findIndex((m) => m.id === previous.details.firstKeptMessageId) : -1;
	// ANTI-CHURN GUARD: when the cut cannot advance past the previous
	// kept boundary, the span is empty (or repeats it) — the kept tail
	// alone carries the projection and re-summarizing the same span
	// cannot shrink it. Reachable only when the threshold sits below
	// kept-tail + summary (a hand-edited record below the settings
	// floor); skipping keeps the loop honest instead of churning.
	if (previous && prevKept !== -1 && cut <= prevKept) {
		console.info(
			`[chat ${chatId}] compaction skipped — the kept tail alone exceeds the threshold (raise it or shrink the tail)`,
		);
		return;
	}

	const run: CompactionRun = { messages, record, cut, tokensBefore, previous, prevKept };
	emit("compaction-changed", { chatId, running: true });
	try {
		if (deps.renderPages && (await compactToPages(deps, chatId, run, deps.renderPages))) return;
		await compactToSummary(deps, chatId, run);
	} catch (err) {
		// A failed compaction leaves the record untouched — the next
		// turn-start gate retries (the same self-healing law as the
		// extraction trigger).
		console.error(`[chat ${chatId}] compaction failed:`, err);
	} finally {
		emit("compaction-changed", { chatId, running: false });
	}
}

/**
 * The gate + trigger in one: await any in-flight compaction, then — if
 * the record is STILL over threshold — run one synchronously (the
 * caller's request waits; the owner's structural-gate ruling). Idempotent
 * under concurrency through the registry mutex.
 */
export async function ensureCompacted(deps: CompactionDeps, chatId: string): Promise<void> {
	// Skipped under tests, the extraction-trigger precedent: scripted
	// chats are fixtures — the service itself is tested directly with an
	// injected summarizer.
	if (process.env.NODE_ENV === "test" && !deps.summarize) return;
	await awaitCompaction(chatId);
	// Another fresh preflight may have started a summary after our initial
	// structural check. Join it BEFORE any eligibility/threshold early exit:
	// those checks govern new runs, never permission to bypass a live one.
	const concurrent = state().inFlight.get(chatId);
	if (concurrent) {
		await concurrent;
		return;
	}
	// AGY owns its native history and compaction. Preserve the structural
	// wait above, but never generate a host summary or cut for this route.
	if (deps.engine.model.provider === ANTIGRAVITY_PROVIDER || deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	if (projectedContextTokens(deps.projectMessages?.(record) ?? record.messages, deps.systemPromptTokens, model, estimateDensity(deps.engine.model), readsImages(deps.engine.model)) <= deps.thresholdTokens) return;
	const admitted = state().inFlight.get(chatId);
	if (admitted) {
		await admitted;
		return;
	}
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	try {
		await run;
	} finally {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	}
}

/**
 * The settle kick (fire-and-forget): the turn settled, the learner is
 * about to read/answer — if the projection is over threshold, the
 * summary starts NOW and finishes inside the pause. Wired at
 * chat-handler's onFinish tail; engineless or over-threshold-nothing
 * are silent no-ops. The next turn's ensureCompacted gate picks up
 * whatever this leaves running.
 */
export function kickCompaction(buildDeps: () => CompactionDeps | null, chatId: string): void {
	if (state().inFlight.has(chatId)) return;
	const deps = buildDeps();
	if (!deps || deps.engine.model.provider === ANTIGRAVITY_PROVIDER || deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	if (projectedContextTokens(record.messages, deps.systemPromptTokens, deps.includeReasoning ? deps.engine.model : undefined, estimateDensity(deps.engine.model), readsImages(deps.engine.model)) <= deps.thresholdTokens) return;
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	void run.finally(() => {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	});
}
