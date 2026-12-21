"use client";

import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { JOB_TOOLS, QUESTION_TOOLS, SEND_TO_USER_TOOL, type ArtifactPartProps, type DispatchJobStatus, type LhViewPart, type PluginCodeBlockProps, type PluginToolRenderProps } from "@/src/core";
import { usePlugins } from "@/components/plugins";
import type { CodeBlockRegistration, ToolRendererRegistration, PluginMount } from "@/components/plugin-manager";
import { artifactRenderers, artifactTranscriptEntryKind, artifactTranscriptKind, showsSettledArtifact } from "@/components/artifacts";
import { LiveToolCard } from "@/components/artifacts/live-tool-card";
import { ToolCallCard } from "@/components/artifacts/tool-call-card";
import { DispatchCard } from "@/components/artifacts/dispatch-card";
import { JobsContext, pluginJobCallIds } from "@/components/jobs-context";

/** The Markdown dispatch uses this same exclusive built-in language. */
export const BUILTIN_MERMAID_LANGUAGE = "mermaid";

/** Only actual exclusive presentation claims: not every backend/internal tool.
 * A function avoids eager access across the existing artifact/chat module cycle. */
export function reservedToolRendererNames(): string[] {
	return [...new Set([...Object.keys(artifactRenderers), ...QUESTION_TOOLS, "plan_init"])];
}

function RendererMount({ registration, mount, label, fallback, corner, markdown }: {
	registration: CodeBlockRegistration | ToolRendererRegistration;
	mount: PluginMount;
	label: string;
	fallback: ReactNode;
	corner?: ReactNode;
	markdown?: string;
}) {
	const { manager } = usePlugins();
	const container = useRef<HTMLDivElement>(null);
	const [failure, setFailure] = useState<{ mount: PluginMount; error: string }>();
	const failed = failure?.mount === mount;
	useEffect(() => {
		if (!manager || !container.current) return;
		return manager.mountRenderer(registration, mount, container.current, error => setFailure({ mount, error }));
	}, [manager, registration, mount]);
	if (!manager || failed) return <>
		{failed && <p role="alert" className="text-xs text-destructive">{label}: {failure.error}</p>}
		{fallback}
	</>;
	const body = <div ref={container} data-plugin-renderer={label} data-selection-markdown={markdown} className="min-w-0" />;
	// Use a host-owned column; a floating corner could cover the plugin's
	// diagram or controls, and a failed renderer has its own fallback copy.
	return corner ? <div className="group/md grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">{body}{corner}</div> : body;
}

export function PluginCodeBlock({ language, source, meta, incomplete, fallback, corner, getMarkdown }: Omit<PluginCodeBlockProps, "signal"> & {
	fallback: ReactNode;
	corner?: ReactNode;
	getMarkdown?: () => string;
}) {
	const { snapshot } = usePlugins();
	const registration = snapshot.codeBlocks.find(entry => entry.renderer.language === language);
	const mount = useMemo<PluginMount>(() => (container, signal) => registration?.renderer.mount(container, { language, source, meta, incomplete, signal }),
		[registration, language, source, meta, incomplete]);
	if (!registration) return <>{fallback}</>;
	return <RendererMount registration={registration} mount={mount} label={`Plugin code block (${language})`} fallback={fallback} corner={corner} markdown={getMarkdown?.()} />;
}

/** Preserve native text (and an honest image attachment note) when no details
 * payload exists. Never serialize image bytes/base64 into the transcript. */
export function nativeToolResultText(result: PluginToolRenderProps["result"]): string | undefined {
	if (!result) return;
	return result.content.map(block => block.type === "text" ? block.text : `[Image attached to the model: ${block.mimeType}]`).join("\n");
}

export function toolFallbackPart(part: LhViewPart): ArtifactPartProps["part"] {
	return {
		...part, type: part.type, state: part.state ?? "input-available", toolCallId: part.toolCallId ?? "",
		output: part.output ?? part.result?.details ?? nativeToolResultText(part.result),
	};
}

/** null = host-owned but no settled card; undefined = extensible fallback. */
function builtinRenderer(toolName: string) {
	if (Object.hasOwn(artifactRenderers, toolName)) return artifactRenderers[toolName];
	return toolName === "plan_init" || (QUESTION_TOOLS as readonly string[]).includes(toolName) ? null : undefined;
}

function isPluginDispatch(part: LhViewPart, jobs: readonly DispatchJobStatus[]): boolean {
	// Native ACK details identify dispatch even before the jobs feed catches up.
	// A later synthetic result must not turn back into its original dispatch.
	const ack = part.result?.details as { jobId?: unknown; dispatched?: unknown } | null | undefined;
	return !part.background && part.state === "output-available" && !part.result?.isError && (
		(ack !== null && typeof ack === "object" && typeof ack.jobId === "string" && ack.dispatched === true) ||
		(part.toolCallId !== undefined && pluginJobCallIds(jobs).has(part.toolCallId))
	);
}

/** Only generic traces group together. Quiet transcripts also omit live
 * input previews, internal retries and calls with no inline artifact yet. */
export function isToolTrace(part: LhViewPart, renderers: readonly ToolRendererRegistration[], jobs: readonly DispatchJobStatus[], mode: "group" | "hide"): boolean {
	if (!part.type.startsWith("tool-") || part.pluginQuestion || part.pluginProblem || part.background) return false;
	const name = part.type.slice("tool-".length);
	const builtin = builtinRenderer(name);
	if (mode === "hide") {
		if (part.state === "output-error" || name === "plan_init") return true;
		if (builtin !== undefined && part.state === "input-streaming") return true;
		if (part.state === "input-available" && (name === "show_image" || name === "pdf" || (JOB_TOOLS as readonly string[]).includes(name))) return true;
	}
	if (builtin !== undefined) return builtin === ToolCallCard;
	return name !== SEND_TO_USER_TOOL && !renderers.some(entry => entry.renderer.toolName === name) && !isPluginDispatch(part, jobs);
}

/** Ordinary tools retain the expandable trace; accepted background calls use
 * the native dispatch/status card. Custom renderers replace either default body.
 * Worker results keep their own fallback; in a quiet transcript a failed
 * custom mount still reports its alert without revealing a tool trace. */
export function PluginToolRenderer({ part, fallback: suppliedFallback, showAgentActivity = true }: { part: LhViewPart; fallback?: ReactNode; showAgentActivity?: boolean }) {
	const { snapshot } = usePlugins();
	const jobs = useContext(JobsContext);
	const toolName = part.type.slice("tool-".length);
	const background = part.background as PluginToolRenderProps["background"];
	const pluginId = background?.pluginId, taskId = background?.taskId, status = background?.status;
	const registration = isToolState(part.state) ? snapshot.toolRenderers.find(entry => entry.renderer.toolName === toolName) : undefined;
	const content = part.result?.content, details = part.result?.details, isError = part.result?.isError;
	const mount = useMemo<PluginMount>(() => (container, signal) => {
		if (!registration || !isToolState(part.state)) return;
		return registration.renderer.mount(container, {
			toolName, toolCallId: part.toolCallId ?? "", input: part.input, state: part.state,
			output: part.output, errorText: part.errorText,
			...(content ? { result: { content, details, isError: isError ?? false } } : {}),
			...(pluginId !== undefined && taskId !== undefined && status !== undefined ? { background: { pluginId, taskId, status } } : {}), signal,
		});
	}, [registration, toolName, part.toolCallId, part.input, part.state, part.output, part.errorText, content, details, isError, pluginId, taskId, status]);
	if (part.pluginQuestion) return <p role="status" className="text-xs text-muted-foreground">Question unavailable</p>;
	const fallback = suppliedFallback ?? (isPluginDispatch(part, jobs)
		? <DispatchCard kind="plugin" toolCallId={part.toolCallId ?? ""} />
		: showAgentActivity ? <ToolCallCard part={toolFallbackPart(part)} /> : null);
	if (!registration || !isToolState(part.state)) return fallback;
	return <RendererMount registration={registration} mount={mount} label={`Plugin tool (${toolName})`} fallback={fallback} />;
}

function isToolState(state: unknown): state is PluginToolRenderProps["state"] {
	return state === "input-streaming" || state === "input-available" || state === "output-available" || state === "output-error";
}

function builtinToolPresentation(part: LhViewPart) {
	const Builtin = builtinRenderer(part.type.slice("tool-".length));
	if (Builtin === undefined) return;
	const visiblySettled = Builtin && showsSettledArtifact(Builtin, part);
	const kind = visiblySettled ? artifactTranscriptKind(Builtin) : null;
	const entryKind = Builtin ? artifactTranscriptEntryKind(Builtin) : "tool";
	if (part.state === "input-streaming") return { Renderer: LiveToolCard, visibility: kind ?? "transient" as const, entryKind };
	return { Renderer: visiblySettled ? Builtin : null, visibility: kind, entryKind };
}

/** Registered plugin bodies and their fallbacks both occupy the same slot. A
 * built-in live-only trace, however, may disappear at the ACK (e.g. plan_init).
 * Keep it visible without using it to commit a prose rule. */
export function transcriptToolPresentation(part: LhViewPart) {
	const builtin = builtinToolPresentation(part);
	return builtin ?? { visibility: "work" as const, entryKind: "tool" as const };
}

/** Called by chat's default tool branch AFTER its explicit question/dock
 * handling. Built-in cards and the hidden settled plan call remain exclusive;
 * only the generic fallback slot is extensible by plugins. */
export function ToolPartRenderer({ part, showAgentActivity }: { part: LhViewPart; showAgentActivity?: boolean }) {
	// Attempts/unreadable metadata must never fall through to raw payloads or
	// validator error text, including when the renderer is missing.
	if (part.pluginQuestion) return <p role="status" className="text-xs text-muted-foreground">Question unavailable</p>;
	const builtin = builtinToolPresentation(part);
	if (builtin) return builtin.Renderer ? <builtin.Renderer part={part as ArtifactPartProps["part"]} /> : null;
	return <PluginToolRenderer part={part} showAgentActivity={showAgentActivity} />;
}
