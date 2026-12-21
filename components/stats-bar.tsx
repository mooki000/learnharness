"use client";

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { EllipsisIcon } from "lucide-react";
import { ANTIGRAVITY_PROVIDER, CLAUDE_CODE_PROVIDER, codexSpeedsFor, sessionCacheHitRate, subscriptionLabels, subscriptionLabel, type ChatSettings, type cliContextWindowOf, type SessionPricing, type TurnUsage } from "@/src/core";
import { formatTokens, formatUsd, planCostLabel, prettyModel } from "@/components/usage-format";
import { ComposerModelSeed, ModelControl, catalogLimits, composerModelLabel, longestThinkingLabel, modelLabelCells, useModelCatalog } from "@/components/model-picker";
import { usePopoverDismiss } from "@/components/popover-dismiss";
import { INTERACTION_LAYER_Z_BASE } from "@/components/host-dialog";
import { useAppearance } from "@/components/settings/appearance";
import { useInteractionLayers } from "@/components/interaction-layers";
import { MenuPortalHost } from "@/components/menu-shell";
import { Hint } from "@/components/ui/hint";

export function formatContextMeasurement(tokens: number | null, limit: number | null): string {
	const numerator = tokens === null ? "?" : formatTokens(tokens);
	return limit === null ? numerator : `${numerator} / ${formatTokens(limit)}`;
}

function isCliModel(model: string) {
	return model.startsWith(`${CLAUDE_CODE_PROVIDER}:`) || model.startsWith(`${ANTIGRAVITY_PROVIDER}:`);
}

/** CLI aliases have no global catalog limit: only this session's matching
 * response can supply a denominator. Other providers keep their catalog join. */
export function contextLimitForModel(model: string | undefined, limits: ReadonlyMap<string, number> | undefined,
	cliWindow: ReturnType<typeof cliContextWindowOf> = null): number | null {
	if (!model) return null;
	if (isCliModel(model)) return cliWindow?.model === model ? cliWindow.tokens : null;
	return limits?.get(model) ?? null;
}

/** How long the auto-hidden bar stays after the pointer has left it. */
const HIDE_DELAY_MS = 400;

/**
 * Whether the auto-hidden bar is shown (appearance.autoHideStatsBar). `slot`
 * wraps the bar and the bottom-edge strip. `hold` is the caller's own reason
 * to keep it (dictation running, a live call): that state belongs to
 * components this bar does not own, so it arrives as a prop, not as DOM
 * sniffing. Same shape as the top bar's hook (components/top-bar.tsx), minus
 * its scroll rule and its desktop-window exemption: this bar has no window
 * controls, so the desktop app hides it too.
 */
function useAutoHide(enabled: boolean, hold: boolean, slot: RefObject<HTMLDivElement | null>, bar: RefObject<HTMLDivElement | null>): boolean {
	const [shown, setShown] = useState(false);
	// The pointer is on the strip or the bar. A ref: it must outlive the effect
	// below re-running when `hold` flips under a resting pointer.
	const insideRef = useRef(false);
	useEffect(() => {
		const wrap = slot.current, content = bar.current;
		if (!enabled || !wrap || !content) { insideRef.current = false; return; }
		const edge = wrap.querySelector<HTMLElement>(".lh-stats-edge");
		let timer: number | undefined;
		// Keyboard focus (a mouse click's focus does not count) and a menu opened
		// from the bar (menus live in portals: leaving the bar for one must not
		// hide it, and its trigger says it is open) keep the bar, like `hold`.
		const held = () => {
			const focused = document.activeElement;
			return hold
				|| (focused instanceof Element && content.contains(focused) && focused.matches(":focus-visible"))
				|| content.querySelector('[aria-expanded="true"], [data-state="open"]') !== null;
		};
		const cancel = () => { window.clearTimeout(timer); timer = undefined; };
		const later = () => {
			cancel();
			const check = () => {
				if (insideRef.current) return;
				if (held()) { timer = window.setTimeout(check, HIDE_DELAY_MS); return; }
				setShown(false);
			};
			timer = window.setTimeout(check, HIDE_DELAY_MS);
		};
		const enter = (event: PointerEvent) => { if (event.pointerType === "touch") return; insideRef.current = true; cancel(); setShown(true); };
		const leave = (event: PointerEvent) => { if (event.pointerType === "touch") return; insideRef.current = false; later(); };
		const focusIn = (event: FocusEvent) => {
			if (event.target instanceof Element && event.target.matches(":focus-visible")) { cancel(); setShown(true); }
		};
		const focusOut = () => { if (!insideRef.current) later(); };
		const tap = (event: PointerEvent) => { if (event.pointerType === "touch") setShown(value => !value); };
		// Touch has no hover: a touch elsewhere puts the bar away again. While
		// something still holds it, the usual check hides it once that lets go
		// (an open menu's own outside-tap close may land after this listener).
		const touchElsewhere = (event: PointerEvent) => {
			if (event.pointerType !== "touch" || !(event.target instanceof Node) || wrap.contains(event.target)) return;
			if (held()) later();
			else { cancel(); setShown(false); }
		};
		// A hold that starts shows the bar; when it ends the usual delay applies.
		if (hold) setShown(true);
		else if (!insideRef.current) later();
		wrap.addEventListener("pointerenter", enter);
		wrap.addEventListener("pointerleave", leave);
		content.addEventListener("focusin", focusIn);
		content.addEventListener("focusout", focusOut);
		edge?.addEventListener("pointerdown", tap);
		document.addEventListener("pointerdown", touchElsewhere, true);
		return () => {
			cancel();
			document.removeEventListener("pointerdown", touchElsewhere, true);
			wrap.removeEventListener("pointerenter", enter);
			wrap.removeEventListener("pointerleave", leave);
			content.removeEventListener("focusin", focusIn);
			content.removeEventListener("focusout", focusOut);
			edge?.removeEventListener("pointerdown", tap);
		};
	}, [enabled, hold, slot, bar]);
	return enabled && (shown || hold);
}

/**
 * The below-composer stats bar (wave 4 observability): the session's
 * context window at left and model + thinking level at right. Clicking
 * the context meter opens billing, providers and the per-turn breakdown.
 *
 *  Pre-chat views (home, /chat/new) render NO left side at all (owner,
 *  wave 7 sweep: the knowledge-context budget slider that used to live
 *  there died with the injection; a "— · —" summary over an empty
 *  popover is pure noise) — the dictation strip's middle simply widens.
 *
 * Spending arrives already priced by the server through Pi's catalog and
 * calculator. Missing cost stays "—", never fake zero. Context is a separate
 * completed-conversation measurement, never a money-log/summarizer fold or
 * transcript estimate. Its denominator follows the selected model, from the
 * catalog or the session's CLI report. Only Antigravity's selected route
 * shows its native occupancy instead of the usual usage-bucket reading.
 * Successful compaction clears the numerator and any old CLI report.
 *
 * AUTO-HIDE (fork, appearance.autoHideStatsBar): the row takes no height
 * until it is needed and then grows in the flow, pushing the composer up —
 * it never lies over it. It shows while the pointer is on the bottom-edge
 * strip or on the row, while keyboard focus or an open menu is inside it,
 * while `keepShown` is set (dictation recording, a live call), and on touch
 * after a tap on the strip. See `.lh-stats-slot` in app/globals.css.
 */
export function StatsBar({
	turns,
	contextTokens = null,
	cliContextWindow = null,
	pricing,
	dictationSlot,
	chatId,
	leadingSlot,
	onModelChange,
	keepShown = false,
	portalHostRef,
}: {
	turns: TurnUsage[];
	contextTokens?: number | null;
	cliContextWindow?: ReturnType<typeof cliContextWindowOf>;
	pricing?: SessionPricing;
	/** The bound session (per-session models, owner 2026-09-28): present
	 *  on the in-session bar — the model control binds THE SESSION'S own
	 *  record; absent on the draft surfaces, where it binds the strong
	 *  slot (the new-session default). */
	chatId?: string;
	/** The same effective identity the visible model control owns. */
	onModelChange?: (model: string | undefined) => void;
	/** In a session, the unclipped page body keeps the panel in the same
	 * paint and interaction stratum as the dock and newer session views. */
	portalHostRef?: RefObject<HTMLElement | null>;
	/** The dictation strip (STT wave, 2026-09-17): the row's middle is dead
	 *  space between the session data and the model control — the mic
	 *  button lives there, and while recording the meter unfurls to fill
	 *  whatever width the row has (owner placement). */
	dictationSlot?: ReactNode;
	/** The row's LEFT edge (practice sessions, 2026-10-04): the home
	 *  composer's teach | practice switch rides here — before the session
	 *  data (which renders nothing pre-chat on that surface). */
	leadingSlot?: ReactNode;
	/** Keep an auto-hidden bar shown: dictation is recording or starting, or a
	 *  live voice call is connecting, active or paused (the bar then carries the
	 *  call's controls). Ignored while the setting is off. */
	keepShown?: boolean;
}) {
	const { appearance: { autoHideStatsBar } } = useAppearance();
	const slotRef = useRef<HTMLDivElement>(null);
	const rootRef = useRef<HTMLDivElement>(null);
	const shown = useAutoHide(autoHideStatsBar, keepShown, slotRef, rootRef);
	const [open, setOpen] = useState(false);
	const [selectedModel, setSelectedModel] = useState<string | undefined>();
	const seed = useContext(ComposerModelSeed);
	const [{ model, modelCells, thinkingCells }, setFit] = useState(() => ({
		model: seed?.model,
		modelCells: modelLabelCells(composerModelLabel(seed?.model?.id)),
		thinkingCells: longestThinkingLabel(seed?.levels, seed?.thinkingLevel),
	}));
	const updateFit = useCallback((modelCells: number, thinkingCells: number, model?: ChatSettings["model"]) =>
		setFit({ model, modelCells, thinkingCells }), []);
	const scope = useId().replace(/[^a-zA-Z0-9-]/g, "");
	const hasStats = !!(chatId || turns.length);
	// Size against the fixed dock, never the reflowed row. Reserve speed
	// chrome by display identity, before the catalog authorizes the control:
	// Fast is 28px + a gap; ChatGPT's longest label is Ultrafast + a caret.
	const speed = chatId && codexSpeedsFor(model).length ? model?.provider : undefined;
	const speedPicker = speed === "chatgpt";
	const rowRem = 5.875 + (speedPicker ? 2 : speed ? 2.125 : 0);
	const rowBorders = speedPicker ? 6 : 4;
	const rowCells = modelCells + Math.max(thinkingCells, longestThinkingLabel()) + 2 + (speedPicker ? 10 : 0);
	// Session dictation shares its lane with Live + the voice picker.
	// Budget the longer Resume label and enough room to reach End in a call.
	const voice = !!(chatId && dictationSlot);
	const labeledMicRem = voice ? 7.125 : 2.75;
	const labeledCells = rowCells + (voice ? 13 : 7);
	const labeledBorders = rowBorders + (voice ? 5 : 2);
	const iconMicRem = voice ? 7.5 : 1.75;
	const compactStatsRem = hasStats ? 2 : 0; // 20px button + 12px gap
	// A speed button shouldn't force a second row while the four 12px
	// toolbar gutters can still shrink to 6px each.
	const tightGutters = voice && !!speed;
	const rule = (rem: number, cells: number, px: number, style: string) =>
		`@container lh-composer-fit (width < calc(${rem}rem + ${cells}ch + ${px}px)) { [data-lh-composer-layout="${scope}"] { ${style} } }`;
	const queries = [
		hasStats && rule(rowRem + labeledMicRem + 1.5, labeledCells + 20, labeledBorders, "--lh-composer-stats: compact"),
		rule(rowRem + labeledMicRem + compactStatsRem, labeledCells, labeledBorders, "--lh-composer-mic: icon"),
		rule(rowRem + iconMicRem + compactStatsRem - (tightGutters ? 1.5 : 0), rowCells, rowBorders, "--lh-composer-layout: stacked"),
		// Home's teach/practice switch moves above the actions before they shrink.
		leadingSlot && rule(rowRem + labeledMicRem + 10.125, labeledCells, labeledBorders, "--lh-composer-leading: above"),
	].filter(Boolean).join("\n");
	const modelChanged = useCallback((model: string | undefined) => {
		setSelectedModel(model);
		onModelChange?.(model);
	}, [onModelChange]);
	// Same dropdown discipline as the model control (owner, df4433f treatment,
	// stats round 1): close on any pointerdown outside the bar or on Escape.
	const barRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const controller = useInteractionLayers();
	const popupLayer = usePopoverDismiss(barRef, open && hasStats, () => setOpen(false), { layerRootRef: panelRef, insideRef: panelRef });
	const anchorName = `--lh-stats-${popupLayer.id.replace(/[^a-zA-Z0-9-]/g, "")}`;
	const portal = open ? (portalHostRef ? portalHostRef.current : controller.getPortalContainer(barRef.current)) : null;
	// The picker reports its effective selection. CLI windows are session-
	// scoped; unknown metadata always means usage-only, never a guessed maximum.
	const { catalog } = useModelCatalog();
	const limits = useMemo(() => (catalog ? catalogLimits(catalog) : undefined), [catalog]);
	const limit = contextLimitForModel(selectedModel, limits, cliContextWindow);
	const contextLabel = formatContextMeasurement(contextTokens, limit);
	const detail = useMemo(() => {
		if (!open) return null;
		const { cost = 0, unpriced = turns.length, subscription = 0 } = pricing ?? {};
		const providers = pricing?.subscriptionProviders ?? subscriptionLabels(turns.map((turn) => turn.model));
		const cliBilled = turns.some((turn) => isCliModel(turn.model));
		const priced = turns.length > unpriced + subscription;
		return {
			unpriced, subscription, providers, cacheHitRate: sessionCacheHitRate({ turns }),
			costLabel: planCostLabel(priced ? cost : null, cliBilled ? [...providers, "CLI"] : providers),
		};
	}, [open, pricing, turns]);

	const bar = (
		<div
			ref={rootRef}
			data-testid="stats-bar"
			// pointer-events-auto: the sticky composer wrapper is pointer-events-none
			// (so its transparent gradient area never blocks scrolling) — this row
			// must re-enable events or every control on it is dead (the model-
			// control wave caught this live: buttons rendered, clicks never landed).
			className="lh-composer-toolbar pointer-events-auto relative flex flex-wrap items-center justify-between gap-3 px-3 pt-2 text-xs text-muted-foreground"
		>
			{/* The leading slot (2026-10-04): the leftmost control surface —
			    the home composer's mode switch. */}
			{leadingSlot && <div className="lh-composer-leading">{leadingSlot}</div>}
			{/* The left side: the session-data summary — only once a session
			    exists (turns). Pre-chat renders nothing (see the header). */}
			{hasStats && (
			<div ref={barRef} style={{ anchorName }} className="lh-composer-stats">
				<Hint label="Session stats" side="top">
					<button
						type="button"
						onClick={() => setOpen((o) => !o)}
						aria-label={`Session stats: ${contextLabel}`}
						aria-expanded={open}
						data-testid="stats-summary"
						className="lh-composer-summary tabular-nums transition-colors hover:text-foreground"
					>
						<span className="lh-composer-stats-full">
							<span data-testid="stats-context">{contextLabel}</span>
						</span>
						<span className="lh-composer-stats-compact hidden">
							<EllipsisIcon aria-hidden className="size-4" />
						</span>
					</button>
				</Hint>
				{portal && detail && createPortal(
					<div
						ref={panelRef}
						data-testid="stats-detail"
						style={{ positionAnchor: anchorName, zIndex: INTERACTION_LAYER_Z_BASE + popupLayer.order }}
						className="lh-stats-detail mb-1.5 rounded-xl border bg-card p-3 text-xs text-muted-foreground shadow-xl"
					>
						<div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
							Session stats
						</div>
						<div className="flex flex-col gap-1 text-muted-foreground">
							<div className="flex justify-between gap-2">
								<span>Context (last call)</span>
								<span className="tabular-nums text-card-foreground">
									{contextLabel}
								</span>
							</div>
							{selectedModel && isCliModel(selectedModel) && (
								<p>Window reported by {selectedModel.startsWith(`${ANTIGRAVITY_PROVIDER}:`) ? "Antigravity" : "Claude Code"}{selectedModel.startsWith(`${CLAUDE_CODE_PROVIDER}:`) ? "; may be lower for auto-compaction." : "."}</p>
							)}
							<div className="flex justify-between gap-2">
								<span>{detail.subscription ? "Usage" : "Total cost"}</span>
								<span data-testid="stats-cost" className="text-right tabular-nums text-card-foreground">{detail.costLabel}</span>
							</div>
							{detail.cacheHitRate !== null && (
								<div data-testid="stats-cache-hit-rate" className="flex justify-between gap-2">
									<span>Cache hit rate</span>
									<span className="tabular-nums text-card-foreground">{(detail.cacheHitRate * 100).toFixed(1)}%</span>
								</div>
							)}
							{detail.providers.includes("ChatGPT") && <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className="underline underline-offset-2">Manage ChatGPT usage</a>}
							{detail.unpriced > 0 && (
								<div className="flex justify-between gap-2">
									<span>Unpriced turns</span>
									<span className="tabular-nums text-card-foreground">{detail.unpriced}</span>
								</div>
							)}
						</div>
						{turns.length > 0 && (
							<>
								<div className="mb-1 mt-2.5 border-t pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
									Turns
								</div>
								<ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
									{turns.map((turn, i) => {
										const c = pricing?.turnCosts[turn.id] ?? null;
										return (
											<li key={`${turn.messageId}-${i}`} className="flex items-center justify-between gap-2">
												<span className="truncate text-muted-foreground">
													#{i + 1} · {prettyModel(turn.model, true)}
												</span>
												<span className="flex shrink-0 items-center gap-2 tabular-nums text-card-foreground">
													<span className="text-muted-foreground">{turn.steps.length} steps</span>
													<span>{isCliModel(turn.model) ? "CLI" : subscriptionLabel(turn.model) ?? (c === null ? "—" : formatUsd(c))}</span>
												</span>
											</li>
										);
									})}
								</ul>
							</>
						)}
					</div>,
					portal,
				)}
			</div>
			)}
			<MenuPortalHost.Provider value={portalHostRef}>
				<div className="lh-composer-actions">
					{dictationSlot && <div className={voice ? "lh-composer-dictation lh-composer-voice min-w-[7.5rem]" : "lh-composer-dictation"}>{dictationSlot}</div>}
					<ModelControl chatId={chatId} onModelChange={modelChanged} seed={seed} onFit={updateFit} />
				</div>
			</MenuPortalHost.Provider>
		</div>
	);
	return (
		<div className="lh-composer-fit">
			{/* Only lengths, never model text, enter these first-paint queries. */}
			<style>{queries}</style>
			<div className="lh-composer-layout" data-lh-composer-layout={scope} data-speed-controls={tightGutters || undefined}>
				{autoHideStatsBar ? (
					<div ref={slotRef} className="lh-stats-slot" data-shown={shown ? "true" : "false"} data-testid="stats-bar-slot">
						<div className="lh-stats-clip">{bar}</div>
						<div className="lh-stats-edge" aria-hidden="true"><span /></div>
					</div>
				) : bar}
			</div>
		</div>
	);
}
