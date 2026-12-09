/**
 * ARCHIVE INPUT (FORK): the record messages before a compaction cut, rewritten as the plain
 * messages the page renderer prints (see core/archive.ts).
 *
 * What the model reads from the pages is what the learner and the tutor said, so:
 * - The tutor speaks through `send_to_user` calls (Claude). Each call becomes ordinary
 *   assistant text, and its "Message received" result is dropped. Left as a tool call, the
 *   words would print as an escaped JSON argument.
 * - A core question's result (the compact JSON the model was given) becomes a sentence:
 *   what the learner chose or wrote, right or wrong, and the confidence.
 * - Thinking is dropped, images become "[image]", failed generations are skipped (the wire
 *   never carried them either), and plan blocks and old compaction markers are skipped.
 * - Plugin notes (`lhContext`) are background for one turn. They are never copied here.
 *
 * Every record message makes at most one archive message, so `sources[i]` is the record index
 * of archive message i, and any cut the renderer makes is a record message boundary.
 */

import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { citationsToReadableText } from "./citations.ts";
import { QUESTION_TOOLS } from "./pending.ts";
import { SEND_TO_USER_TOOL, type LhMarkerMessage, type LhMessage } from "./native-messages.ts";

export type ArchiveMessage =
	| { role: "user"; content: string }
	| { role: "assistant"; content: Array<{ type: "text"; text: string } | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }> }
	| { role: "toolResult"; toolCallId: string; toolName: string; isError: boolean; content: Array<{ type: "text"; text: string }> };

export interface ArchiveSource {
	messages: ArchiveMessage[];
	/** Record index (in the input) of each archive message. */
	sources: number[];
}

/** Text of a content array; each image is a visible "[image]". */
function plainText(content: UserMessage["content"] | ToolResultMessage["content"]): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? block.text : "[image]")).join("\n");
}

function labelOf(answer: unknown): string {
	if (typeof answer !== "object" || answer === null) return "";
	const { label, letter }: Record<string, unknown> = { ...answer };
	const shown = typeof label === "string" ? `"${label}"` : "";
	return typeof letter === "string" ? `${shown} (shown as ${letter})` : shown;
}

/**
 * A core question's result as a sentence. The result is the compact JSON of compactAnswerForModel
 * (question-core.ts); anything else is kept as it is.
 */
export function describeQuestionResult(text: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return text;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return text;
	const a: Record<string, unknown> = { ...parsed };
	if (typeof a.kind !== "string") return text;
	if (a.dismissed === true) return "The learner dismissed the question without answering.";
	const parts: string[] = [];
	if (a.dontKnow === true) parts.push("The learner answered \"I don't know\".");
	if (Array.isArray(a.answers) && a.answers.length > 0) parts.push(`The learner chose ${a.answers.map(labelOf).join(" and ")}.`);
	if (typeof a.text === "string" && a.text) parts.push(`The learner wrote: ${a.text}`);
	if (typeof a.other === "string" && a.other) parts.push(`The learner added: ${a.other}`);
	if (typeof a.correct === "boolean") parts.push(`That is ${a.correct ? "right" : "wrong"}.`);
	if (typeof a.confidence === "number") parts.push(`Stated confidence: ${a.confidence}.`);
	if (typeof a.thinking === "string" && a.thinking) parts.push(`The learner's reasoning: ${a.thinking}`);
	if (typeof a.thinkingWhileReading === "string" && a.thinkingWhileReading) parts.push(`The learner's thoughts while reading: ${a.thinkingWhileReading}`);
	return parts.length > 0 ? parts.join(" ") : text;
}

/** A marker's model-facing text, or null when it has none (UI-only, or an old compaction). */
function markerText(marker: LhMarkerMessage): string | null {
	if (marker.customType === "compaction" || marker.customType === "plan-block" || marker.customType === "problem-dismissed") return null;
	if (marker.customType === "side-question" && !marker.content) return null;
	return citationsToReadableText(marker.content);
}

/** The archive messages for a span of the record, in order. */
export function toArchiveMessages(span: readonly LhMessage[]): ArchiveSource {
	const messages: ArchiveMessage[] = [];
	const sources: number[] = [];
	// Calls whose result must not print: send_to_user's is an acknowledgement.
	const spoken = new Set<string>();
	span.forEach((message, index) => {
		const push = (archived: ArchiveMessage) => {
			messages.push(archived);
			sources.push(index);
		};
		switch (message.role) {
			case "user": {
				const text = plainText(message.content).trim();
				if (text) push({ role: "user", content: citationsToReadableText(text) });
				return;
			}
			case "assistant": {
				const assistant: AssistantMessage = message;
				if (assistant.stopReason === "error" || assistant.stopReason === "aborted") return;
				const content: Extract<ArchiveMessage, { role: "assistant" }>["content"] = [];
				for (const block of assistant.content) {
					if (block.type === "text") {
						if (block.text.trim()) content.push({ type: "text", text: block.text });
					} else if (block.type === "toolCall") {
						const said = block.name === SEND_TO_USER_TOOL ? block.arguments.message : undefined;
						if (typeof said === "string") {
							spoken.add(block.id);
							if (said.trim()) content.push({ type: "text", text: said });
						} else {
							content.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments });
						}
					}
				}
				if (content.length > 0) push({ role: "assistant", content });
				return;
			}
			case "toolResult": {
				if (spoken.has(message.toolCallId)) return;
				const text = plainText(message.content).trim();
				if (!text) return;
				const body = message.isError ? `[error] ${text}` : (QUESTION_TOOLS as readonly string[]).includes(message.toolName) ? describeQuestionResult(text) : text;
				push({ role: "toolResult", toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError, content: [{ type: "text", text: body }] });
				return;
			}
			case "custom": {
				const text = markerText(message);
				if (text?.trim()) push({ role: "user", content: text });
				return;
			}
		}
	});
	return { messages, sources };
}
