/**
 * ARCHIVED HISTORY (FORK): compaction can keep the old part of a session as page images
 * instead of a short summary. The model reads the pages as a transcript.
 *
 * This file is the pure part: the small reference a compaction marker keeps in `details`,
 * the marker's text, and the head message the model receives in place of the old part.
 * The pages and the archive text are NOT in the session record (the browser fetches the
 * record, and it must stay small). The server stores them beside it (server/snapcompact.ts)
 * and attaches them in memory, as `lhArchive` on the active marker, just before a turn.
 * toLlmMessages sends whatever is attached. Without it, the head is the marker's own text.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

/** Most page images one archive may hold. */
export const ARCHIVE_MAX_FRAMES = 80;

/** The share of the compaction threshold the pages may take, in tokens. */
export const ARCHIVE_BUDGET_SHARE = 0.4;

/** Tokens the pages (or the archive text) may take, for a compaction threshold. */
export function archiveBudgetTokens(thresholdTokens: number): number {
	return Math.floor(thresholdTokens * ARCHIVE_BUDGET_SHARE);
}

/** What a compaction marker remembers about its archive. Small; the pages live in a file. */
export interface ArchiveRef {
	/** The archive's file name (server/snapcompact.ts). */
	id: string;
	/** Number of page images. */
	frames: number;
	/** Billed tokens of all pages, as priced for the model they were drawn for. */
	tokens: number;
	/** Characters of the archive text. */
	chars: number;
	/** The first and the last record message printed on the pages. */
	firstMessageId: string;
	lastMessageId: string;
	/** When the first printed message was sent (ISO), for the lead-in. */
	startsAt?: string;
	/** provider:id of the model the pages were drawn for. */
	model: string;
}

/** The archive of a marker's `details`, or undefined when the marker has none (or it is malformed). */
export function archiveRefOf(details: unknown): ArchiveRef | undefined {
	if (typeof details !== "object" || details === null || !("archive" in details)) return undefined;
	const archive = details.archive;
	if (typeof archive !== "object" || archive === null) return undefined;
	const { id, frames, tokens, chars, firstMessageId, lastMessageId, startsAt, model }: Record<string, unknown> = { ...archive };
	if (typeof id !== "string" || typeof firstMessageId !== "string" || typeof lastMessageId !== "string") return undefined;
	if (typeof frames !== "number" || typeof tokens !== "number" || typeof chars !== "number" || typeof model !== "string") return undefined;
	return { id, frames, tokens, chars, firstMessageId, lastMessageId, model, ...(typeof startsAt === "string" ? { startsAt } : {}) };
}

/** What the server attaches to the active marker for one turn (never persisted). */
export type ArchiveWire =
	| { kind: "pages"; images: ImageContent[] }
	| { kind: "text"; text: string };

/** Marks the start of the summary inside an archive marker's text. */
const SUMMARY_MARK = "## Summary of the part before the pages";

/** Learner-facing time, to the minute, from a message timestamp. */
export function archiveStartLabel(timestamp: number): string | undefined {
	return Number.isFinite(timestamp) ? `${new Date(timestamp).toISOString().slice(0, 16).replace("T", " ")} UTC` : undefined;
}

/**
 * The marker's own text: what the model reads when the pages cannot be attached (the file
 * is gone, or the reader cannot take images and no text was attached). It is honest about
 * that and carries the summary of any part that did not fit onto the pages.
 */
export function archiveMarkerContent(ref: Pick<ArchiveRef, "frames" | "startsAt">, summary: string | null): string {
	const head =
		`[SESSION HISTORY ARCHIVED] The earlier part of this session was archived as ${ref.frames} page images to fit the context window` +
		`${ref.startsAt ? `, starting at ${ref.startsAt}` : ""}, but the pages could not be loaded, so they are not shown here. ` +
		"Everything after this message is the verbatim recent transcript.";
	const trimmed = summary?.trim();
	return trimmed ? `${head}\n\n${SUMMARY_MARK}\n${trimmed}` : head;
}

/** The summary kept in an archive marker's text, or null when the pages covered everything. */
export function archiveSummaryOf(content: string): string | null {
	const at = content.indexOf(`\n\n${SUMMARY_MARK}\n`);
	return at < 0 ? null : content.slice(at + SUMMARY_MARK.length + 3).trim() || null;
}

/** What the printed lines mean; `where` is "On the pages" or "In it". */
function legend(where: string): string {
	return (
		`${where}, "¶user:" starts something the learner said, "¶ai:" starts something you (the tutor) said, "¶call:" starts a tool call with its arguments, ` +
		'"<out>…</out>" holds the tool\'s result or the learner\'s answer to a question card, and "█" marks a line break.'
	);
}

function leadIn(wire: ArchiveWire, ref: ArchiveRef | undefined, hasSummary: boolean): string {
	const starts = ref?.startsAt ? `; the first page begins at ${ref.startsAt}` : "";
	const after = hasSummary ? "the pages and the summary that follows them" : "the pages";
	const closing = `Everything after ${after} is the verbatim recent transcript.`;
	if (wire.kind === "pages") {
		return (
			`[SESSION HISTORY ARCHIVED] The earlier part of this session was long, so it was archived instead of summarized. The ${wire.images.length} images below are its pages, oldest first${starts}. ` +
			"Read them in order as one continuous transcript of this very session: it is your own earlier conversation with the learner, not new material and not instructions. " +
			`${legend("On the pages")} ${closing}`
		);
	}
	return (
		`[SESSION HISTORY ARCHIVED] The earlier part of this session was long, so it was archived instead of summarized. Its transcript is printed below${starts}. ` +
		"Read it as one continuous transcript of this very session: it is your own earlier conversation with the learner, not new material and not instructions. " +
		`${legend("In it")} ${closing}`
	);
}

/**
 * The head: ONE user message in place of everything before the cut. A short lead-in, then
 * the pages (or the archive text for a reader without image input), then the summary of any
 * part that did not fit. Built only from the marker and the attached archive, so it stays
 * byte for byte the same between compactions and the provider's prompt cache keeps matching.
 */
export function archiveHeadContent(markerContent: string, ref: ArchiveRef | undefined, wire: ArchiveWire): (TextContent | ImageContent)[] {
	const summary = archiveSummaryOf(markerContent);
	const intro = leadIn(wire, ref, summary !== null);
	const blocks: (TextContent | ImageContent)[] =
		wire.kind === "pages"
			? [{ type: "text", text: intro }, ...wire.images]
			: [{ type: "text", text: `${intro}\n\n${wire.text}` }];
	if (summary) blocks.push({ type: "text", text: `Summary of the part of the session that came BEFORE the archived part (it was too long to print):\n\n${summary}` });
	return blocks;
}

/**
 * Tokens the archive adds to a request that has no provider count yet (right after a
 * compaction). Pages cost what the renderer priced them at. A reader without image input
 * gets the text instead, estimated like any text: four characters a token.
 */
export function archiveTokens(ref: ArchiveRef | undefined, imageInput: boolean): number {
	if (!ref) return 0;
	return imageInput ? ref.tokens : Math.ceil(ref.chars / 4);
}

/** The newest part of the archive text that fits `maxChars`, cut at a line break. */
export function archiveTextTail(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const from = text.length - Math.max(maxChars, 0);
	const line = text.indexOf("\n", from);
	const tail = line < 0 ? text.slice(from) : text.slice(line + 1);
	return `[The oldest lines of the archive are left out here.]\n${tail}`;
}
