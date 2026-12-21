import { useContext, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { toolActivityLabel, type LhViewPart } from "@/src/core";
import { Message, MessageContent } from "./ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "./ai-elements/reasoning";
import { Shimmer } from "./ai-elements/shimmer";
import { BrailleSpinner } from "./braille-spinner";
import { useDisclosure } from "./disclosure-store";
import { blurAfterPointerClick } from "./focus-hygiene";
import { JobsContext } from "./jobs-context";
import { isToolTrace, ToolPartRenderer } from "./plugin-renderers";
import { usePlugins } from "./plugins";

function thinkingRow(part: LhViewPart, index: number, streaming: boolean) {
	return (
		<Reasoning key={index} isStreaming={streaming} className="mb-2">
			<ReasoningTrigger />
			<ReasoningContent>{part.text ?? ""}</ReasoningContent>
		</Reasoning>
	);
}

function stillWorking(part: LhViewPart) {
	return part.state !== "input-available" && part.errorText !== "Operation aborted";
}

/** Keep original part indices for source anchors, side entries and phase
 * boundaries. Only wrap a group if it has something to show. */
export function AssistantParts({ parts, streaming, showAgentActivity, teachStep, sideEntries, older, footer, renderPart }: {
	parts: readonly LhViewPart[];
	streaming: boolean;
	showAgentActivity: boolean;
	older?: boolean;
	footer?: ReactNode;
	teachStep: number | null;
	sideEntries: ReadonlyMap<number, string> | undefined;
	renderPart: (part: LhViewPart, index: number) => ReactNode;
}) {
	const { snapshot } = usePlugins();
	const jobs = useContext(JobsContext);
	const rows: ReactNode[] = [];
	let working = false;
	if (!showAgentActivity) {
		// No disclosures or tool payloads, even with Start expanded enabled.
		// Only a hidden live tail needs a cue; visible content takes it over.
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i]!;
			if (part.type === "step-start") {
				if (i === teachStep || sideEntries?.has(i)) rows.push(renderPart(part, i));
				working = streaming;
				continue;
			}
			if (part.type === "text" && !part.text?.trim()) continue;
			if (part.type === "reasoning" || isToolTrace(part, snapshot.toolRenderers, jobs, "hide")) {
				working = streaming && stillWorking(part);
				continue;
			}
			working = false;
			const row = renderPart(part, i);
			if (row != null) rows.push(row);
		}
	} else {
		// Only consume separators BETWEEN traces. The next lesson block
		// still gets its own step rule.
		for (let start = 0; start < parts.length;) {
			let end = start, calls = 0, failed = 0, stopped = 0, hasThinking = false;
			let cursor = start;
			for (; cursor < parts.length; cursor++) {
				const part = parts[cursor]!;
				if (cursor > start && part.type === "step-start" && cursor !== teachStep && !sideEntries?.has(cursor)) continue;
				if (cursor > start && part.type === "text" && !part.text?.trim()) continue;
				if (part.type === "reasoning") hasThinking ||= !!part.text?.trim();
				else if (isToolTrace(part, snapshot.toolRenderers, jobs, "group")) {
					calls++;
					if (!stillWorking(part)) stopped++;
					else if (part.state === "output-error") failed++;
				} else break;
				end = cursor;
			}
			if (calls) {
				rows.push(<Activity key={`activity-${start}`} parts={parts} start={start} end={end}
					calls={calls} failed={failed} stopped={stopped} hasThinking={hasThinking}
					streaming={streaming && cursor === parts.length} />);
			} else {
				// Thinking without tools retains its original disclosure and live handoff.
				for (let i = start; i <= end; i++) {
					const part = parts[i]!;
					rows.push(part.type === "reasoning" ? thinkingRow(part, i, streaming && i === parts.length - 1) : renderPart(part, i));
				}
			}
			start = end + 1;
		}
	}
	const cue = working ? (
		<span className="flex items-center gap-2 font-ui text-xs font-medium text-muted-foreground">
			<BrailleSpinner />
			<Shimmer as="span" duration={1}>Working…</Shimmer>
		</span>
	) : null;
	if (!rows.length) return footer ? <>{cue}{footer}</> : cue;
	return (
		<Message from="assistant" className="max-w-full" data-older-transcript-row={older ? "" : undefined}>
			<MessageContent className="w-full">{rows}{cue}</MessageContent>
			{footer}
		</Message>
	);
}

function Activity({ parts, start, end, calls, failed, stopped, hasThinking, streaming }: {
	parts: readonly LhViewPart[];
	start: number;
	end: number;
	calls: number;
	failed: number;
	stopped: number;
	hasThinking: boolean;
	streaming: boolean;
}) {
	const [open, setOpen] = useDisclosure("agentThinking", hasThinking);
	const last = parts[end]!;
	const working = streaming && stillWorking(last);
	const retrying = working && last.state === "output-error";
	// Don't mount hidden renderers or serialize every tool payload on each token.
	const details: ReactNode[] | null = open ? [] : null;
	if (details) {
		for (let i = start; i <= end; i++) {
			const part = parts[i]!;
			if (part.type === "reasoning") details.push(thinkingRow(part, i, working && i === end));
			else if (part.type.startsWith("tool-")) details.push(<ToolPartRenderer key={i} part={part} />);
		}
	}
	return (
		<div data-testid="transcript-activity" className="min-w-0 max-w-full" onKeyDown={event => {
			// Let native buttons and summaries activate without also answering a docked question.
			if (event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
			if ((event.key === "Enter" || event.key === " ") && event.target instanceof HTMLElement && event.target.matches("button,summary")) event.stopPropagation();
		}}>
			<button type="button" data-testid="transcript-activity-toggle" aria-expanded={open}
				className="flex min-h-7 max-w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-sm text-left font-ui text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:bg-accent"
				onClick={event => { setOpen(!open); blurAfterPointerClick(event); }}>
				{working ? <span className="flex items-center gap-2" data-testid={retrying ? "tool-retry" : undefined}>
					<BrailleSpinner />
					<Shimmer as="span" duration={1}>{retrying ? "Retrying…" : last.type === "reasoning" ? "Thinking…"
						: last.state === "input-streaming" ? toolActivityLabel(last.type.slice(5)) : "Working…"}</Shimmer>
				</span> : "Activity"}
				<span>· {calls} tool {calls === 1 ? "call" : "calls"}</span>
				{failed > 0 && <span className="text-error">· {failed} failed</span>}
				{stopped > 0 && <span>· {stopped} stopped</span>}
				{hasThinking && <span className="sr-only">Includes agent thinking</span>}
				<ChevronRight aria-hidden className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
			</button>
			{open && <div className="min-w-0 space-y-2 border-l pl-3">{details}</div>}
		</div>
	);
}
