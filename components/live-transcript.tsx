"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDownIcon, ArrowRightIcon, CaptionsIcon, CheckIcon, CopyIcon, Trash2Icon } from "lucide-react";
import { livePractice, type LiveFocus, type LiveTranscriptEntry, type PluginSurfaceTarget } from "@/src/core";
import { Hint } from "./ui/hint";
import { findSurfaceBoundary } from "./plugin-surface-targets";
import type { LiveVoiceController } from "./live-voice";

const intent = { id: ["native-transcript"] } as const;
const id = intent.id[0];

/** React owns the transcript; the page's tab registry owns the portal target.
 * Only the tab identity is saved in layout preferences, never speech or mic state. */
export function useTranscriptPanel(target: PluginSurfaceTarget | undefined, live: LiveVoiceController, blocked: boolean) {
	const [mount, setMount] = useState<{ target: typeof target; root: HTMLElement }>();
	const open = useCallback((explicit: boolean) => {
		const boundary = findSurfaceBoundary(target), panel = boundary?.rightPanel;
		if (!boundary || !panel || !target || boundary.signal.aborted) return;
		panel.requestRemembered(intent, boundary, opening => {
			const slot = panel.region.querySelector<HTMLElement>("[data-right-panel-mounts]");
			if (!slot?.isConnected) { opening.fail(); return; }
			const doc = slot.ownerDocument, root = doc.createElement("div");
			root.className = "flex min-h-0 min-w-0 flex-1 flex-col outline-none";
			root.dataset.rightPanelEntry = "";
			root.tabIndex = -1;
			slot.append(root);
			const opener = opening.explicit && doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
			opening.signal.addEventListener("abort", () => {
				panel.remove(id, !boundary.signal.aborted);
				root.remove();
				setMount(prev => prev?.root === root ? undefined : prev);
			}, { once: true });
			setMount({ target, root });
			opening.attach({ id, root, opener, title: "Transcript", close: opening.dispose });
		}, boundary.signal, explicit);
		if (explicit) panel.revealEntry(id);
	}, [target]);
	useLayoutEffect(() => {
		const panel = findSurfaceBoundary(target)?.rightPanel;
		if (!panel) return;
		const restore = () => {
			if (panel.isLayoutReady() && panel.getLayout().entries.some(entry => entry.id[0] === id)) open(false);
		};
		const off = panel.subscribe(restore);
		restore();
		return off;
	}, [target, open]);
	// A user may hide the tab or work in Notes during the call. Neither a
	// transcript delta nor the call ending may undo that choice.
	const started = useRef(false);
	useEffect(() => {
		if (live.active && !started.current && target) open(true);
		started.current = live.active && !!target;
	}, [target, live.active, open]);
	const queued = live.handoff.pending;
	return {
		button: <Hint label={queued ? "Open transcript · practice queued" : "Open voice transcript"} side="bottom">
			<button type="button" data-testid="live-transcript-open" aria-label="Open voice transcript" onClick={() => open(true)}
				className="lh-no-drag relative flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
				<CaptionsIcon className="size-4" />
				{queued && <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />}
			</button>
		</Hint>,
		panel: mount && mount.target === target ? createPortal(<LiveTranscript live={live} blocked={blocked} />, mount.root) : null,
	};
}

export function formatLiveTranscriptText(entries: readonly LiveTranscriptEntry[]): string {
	return entries.map(entry => `${entry.role === "user" ? "You" : "Tutor"}: ${entry.text}`).join("\n\n");
}

const action = "inline-flex min-h-7 items-center justify-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50";

export function LiveTranscript({ live, blocked = false }: { live: LiveVoiceController; blocked?: boolean }) {
	const { transcriptHistory: entries, active, phase, handoff } = live;
	const [focus, setFocus] = useState<LiveFocus>("mixed");
	const [copied, setCopied] = useState(false);
	const [confirmClear, setConfirmClear] = useState(false);
	const [following, setFollowing] = useState(true);
	const list = useRef<HTMLDivElement>(null);
	const hasVoice = entries.some(entry => entry.role === "user");
	const empty = phase === "connecting" ? "Connecting…" : phase === "paused" ? "Live voice paused" :
		phase === "muted" ? "Microphone muted" : active ? "Listening for your first words…" : "No voice turns yet";
	const pending = handoff.pending;
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	useEffect(() => { if (active || !entries.length) setConfirmClear(false); }, [active, entries.length]);
	useLayoutEffect(() => {
		const el = list.current;
		if (!el || !following) return;
		const end = () => { if (el.clientHeight) el.scrollTop = el.scrollHeight; };
		end();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(end);
		observer?.observe(el);
		return () => observer?.disconnect();
	}, [following]);
	useLayoutEffect(() => {
		const el = list.current;
		if (following && el?.clientHeight) el.scrollTop = el.scrollHeight;
	}, [entries, following]);
	const ask = active ? (blocked ? "End & queue" : "End & send to chat") : blocked ? "Queue for chat" : "Send to chat";
	return <section aria-label="Voice transcript" data-testid="live-transcript" className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden text-sm">
		<div className="flex flex-wrap items-center justify-between gap-1 border-b border-border/60 px-3 py-2">
			<span className="text-xs text-muted-foreground">{active ? phase === "paused" ? "Paused" : phase === "connecting" ? "Connecting…" : "Live" : "This lesson"} · {entries.length} {entries.length === 1 ? "turn" : "turns"}</span>
			{!!entries.length && <div className="flex items-center">
				<button className={action} type="button" data-testid="live-transcript-copy" aria-label="Copy voice transcript" onClick={() => {
					void navigator.clipboard?.writeText(formatLiveTranscriptText(entries)).then(() => setCopied(true)).catch(() => {});
				}}>{copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}{copied ? "Copied" : "Copy"}</button>
				{!active && !pending && <button type="button" className={action} aria-label="Clear voice transcript" disabled={handoff.busy} onClick={() => setConfirmClear(true)}><Trash2Icon className="size-3.5" /></button>}
			</div>}
		</div>
		{confirmClear && !active && !pending && <div className="border-b p-3 text-xs">Clear this transcript? Messages already sent to chat will stay.
			<div className="mt-1 flex flex-wrap"><button type="button" className={action} onClick={() => setConfirmClear(false)}>Cancel</button>
			<button type="button" className={action + " text-destructive"} onClick={() => { setConfirmClear(false); live.clearTranscript(); }}>Clear transcript</button></div></div>}
		<div ref={list} data-testid="live-transcript-list" role="log" aria-label="Voice turns" aria-live="off" className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 select-text"
			onScroll={e => { const el = e.currentTarget; if (el.clientHeight) setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 48); }}>
			{!entries.length && <div className="space-y-2 text-sm leading-relaxed text-muted-foreground">
				<p className="font-medium text-foreground">{empty}</p>
				<p>{active ? "Your conversation will appear here as you speak." : "Choose Live in the lesson bar to talk. You can keep this tab open while you work."}</p>
			</div>}
			{entries.map(entry => <div key={`${entry.role}:${entry.turn}`} data-testid={`live-transcript-entry-${entry.role}-${entry.turn}`}>
				<p className={`mb-1 text-[11px] font-medium tracking-wide uppercase ${entry.role === "user" ? "text-primary" : "text-muted-foreground"}`}>{entry.role === "user" ? "You" : "Tutor"}</p>
				<p dir="auto" className="font-prose leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.text}</p>
			</div>)}
		</div>
		{!following && !!entries.length && <button className={action + " self-center"} type="button" onClick={() => setFollowing(true)}><ArrowDownIcon className="size-3" />Latest</button>}
		{(hasVoice || pending || handoff.message) && <div className="max-h-[46%] space-y-2 overflow-auto border-t border-border/60 p-3 text-xs">
			{handoff.message && <p role="status" className="leading-relaxed">{handoff.message}</p>}
			{pending ? <>
				<p className="font-medium">Queued · {livePractice[pending.focus]}</p>
				<p className="leading-relaxed text-muted-foreground">Finish the open task first. Your next eligible answer or message will bring this to chat.</p>
				<div className="flex flex-wrap"><button type="button" className={action} disabled={handoff.busy} onClick={() => void handoff.run({ cancel: pending.id })}>Cancel request</button>
				{!blocked && !active && <button type="button" className={action} disabled={handoff.busy} onClick={() => void handoff.run({ send: pending.id })}>Send now</button>}</div>
			</> : hasVoice && <>
				<label className="flex flex-col gap-1.5 font-medium">Practice in chat
					<select aria-label="Practice in chat" value={focus} onChange={e => setFocus(e.target.value as LiveFocus)} className="h-8 w-full min-w-0 rounded-md border bg-background px-2">
						{Object.entries(livePractice).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
					</select>
				</label>
				<p className="leading-relaxed text-muted-foreground">{blocked ? "Your current task stays open. Recent voice turns go to your tutor after you answer." : "Use up to 8 recent voice turns for the next exercise."}</p>
				<button data-testid="live-handoff" type="button" disabled={handoff.busy || phase === "connecting"} onClick={() => void handoff.run({ focus })}
					className="flex min-h-8 w-full items-center justify-center gap-2 rounded-md bg-primary px-2 py-1 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
					{handoff.busy ? "Sending…" : ask}<ArrowRightIcon className="size-3.5 shrink-0" />
				</button>
			</>}
		</div>}
	</section>;
}
