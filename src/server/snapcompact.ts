/**
 * ARCHIVED PAGES (FORK): the server side of snapcompact compaction.
 *
 * - `snapcompactFromEnv` — the page renderer client, or undefined when `LH_SNAPCOMPACT_URL` is
 *   not set. The renderer is a separate small service (infra/learnharness/snapcompact in the
 *   Garden repo); the app only talks to it over HTTP.
 * - `withArchivePages` — before a turn, attaches the active marker's pages (or archive text)
 *   to the history in memory, for toLlmMessages to send. Nothing here is saved to the record.
 *
 * Every failure here degrades to what compaction did before: the summary, or the marker's own
 * text. A missing archive file must never break a turn.
 */

import { activeCompactionOf, keptIndexFor, type LhMessage } from "../core/index.ts";
import type { ArchiveMessage } from "../core/archive-messages.ts";
import { archiveRefOf, archiveTextTail, type ArchiveWire } from "../core/archive.ts";
import { readChatArchive } from "../store/chat-archives.ts";

/** How long the app waits for the renderer before it summarizes instead. */
export const RENDER_TIMEOUT_MS = 60_000;

export interface RenderRequest {
	messages: ArchiveMessage[];
	model: { api: string; provider: string; id: string };
	/** The newest messages that fit are drawn; older ones come back as `from`. */
	maxFrames: number;
	maxTokens: number;
}

export interface RenderedPage {
	/** Base64 PNG. */
	data: string;
	mimeType: "image/png";
	width: number;
	height: number;
	tokens: number;
}

export interface RenderResult {
	frames: RenderedPage[];
	chars: number;
	/** The archive as plain text. */
	text: string;
	/** Index in `messages` of the first message on the pages (0 when all fit). */
	from: number;
}

export type PageRenderer = (request: RenderRequest) => Promise<RenderResult>;

function isRenderResult(value: unknown, messageCount: number): value is RenderResult {
	if (typeof value !== "object" || value === null) return false;
	const { frames, chars, text, from }: Record<string, unknown> = { ...value };
	return typeof chars === "number" && typeof text === "string" && typeof from === "number" && Number.isInteger(from) && from >= 0 && from <= messageCount &&
		Array.isArray(frames) &&
		frames.every((frame) => {
			if (typeof frame !== "object" || frame === null) return false;
			const page: Record<string, unknown> = { ...frame };
			return typeof page.data === "string" && page.data.length > 0 && page.mimeType === "image/png" &&
				typeof page.width === "number" && typeof page.height === "number" && typeof page.tokens === "number" && page.tokens > 0;
		});
}

/** The renderer over HTTP. Rejects on a bad status, a timeout or a malformed answer. */
export function httpRenderer(baseUrl: string, timeoutMs = RENDER_TIMEOUT_MS): PageRenderer {
	return async (request) => {
		let response: Response;
		try {
			response = await fetch(new URL("/render", baseUrl), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(request),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			if (error instanceof Error && error.name === "TimeoutError") throw new Error(`no answer within ${timeoutMs / 1000} s`, { cause: error });
			// fetch only says "fetch failed"; the reason (ECONNREFUSED, ENOTFOUND, ...) is on its cause.
			const cause = error instanceof Error ? error.cause : undefined;
			const reason = cause instanceof Error ? ("code" in cause ? String(cause.code) : cause.message) : String(error);
			throw new Error(`could not reach the renderer: ${reason}`, { cause: error });
		}
		if (!response.ok) {
			const detail: unknown = await response.json().catch(() => null);
			const reason = typeof detail === "object" && detail !== null && "error" in detail && typeof detail.error === "string" ? detail.error : "no reason given";
			throw new Error(`the renderer answered ${response.status}: ${reason}`);
		}
		const result: unknown = await response.json();
		if (!isRenderResult(result, request.messages.length)) throw new Error("the renderer's answer was not in the expected shape");
		return result;
	};
}

/** The renderer named by `LH_SNAPCOMPACT_URL`, or undefined: compaction then summarizes, as before. */
export function snapcompactFromEnv(): PageRenderer | undefined {
	const url = process.env.LH_SNAPCOMPACT_URL?.trim();
	return url ? httpRenderer(url) : undefined;
}

// A missing archive is reported once per archive, not on every turn.
const reportedMissing = new Set<string>();

/**
 * The history with the active marker's pages attached for this turn (in a copy of the marker;
 * the stored record is untouched). Without image input the archive text goes instead, newest
 * part first within `maxTextChars`. Returns the same messages when there is nothing to attach:
 * no archive, or its file is missing or unreadable (the marker's own text then stands in).
 */
export function withArchivePages(
	chatId: string,
	messages: readonly LhMessage[],
	reader: { imageInput: boolean; maxTextChars: number },
): readonly LhMessage[] {
	const marker = activeCompactionOf(messages);
	const ref = marker ? archiveRefOf(marker.details) : undefined;
	if (!marker || !ref || keptIndexFor(messages, marker) <= 0) return messages;
	const archive = readChatArchive(chatId, ref.id);
	if (!archive || archive.frames.length === 0) {
		if (!reportedMissing.has(ref.id)) {
			reportedMissing.add(ref.id);
			console.warn(`[chat ${chatId}] the archived pages ${ref.id} could not be read — the model gets the marker's text instead`);
		}
		return messages;
	}
	const wire: ArchiveWire = reader.imageInput
		? { kind: "pages", images: archive.frames.map((frame) => ({ type: "image", data: frame.data, mimeType: frame.mimeType })) }
		: { kind: "text", text: archiveTextTail(archive.text, reader.maxTextChars) };
	return messages.map((message) => (message === marker ? { ...marker, lhArchive: wire } : message));
}
