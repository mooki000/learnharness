"use client";

/**
 * THE TOP BAR (owner standardization ruling, 2026-09-29): one element,
 * every surface — the same mechanics ALWAYS. Born from the chains-overlay
 * incident: its hand-rolled bar broke every rule at once (wrong height,
 * wrong title size, whole-bar no-drag so window drags fell through to
 * text selection, no sidebar reopen, traffic lights over content). The
 * law: whenever a surface has a top bar, it renders THIS component —
 * never a bespoke header.
 *
 * Mechanics baked in (the chat-session bar's proven pattern):
 * - h-15 (60px) — matches the sidebar's wordmark band, one border line.
 * - lh-drag — the window-drag band. NATIVE interactive children
 *   (button/input/a/…) carve out AUTOMATICALLY via the globals.css auto
 *   carve-out rule (owner standardization ruling, 2026-09-29 night) —
 *   "draggable anywhere that is not a clickable element" is structural,
 *   not per-child discipline; manual lh-no-drag is only for clickable
 *   non-natives (spans/divs with onClick).
 * - select-none — dragging never highlights the title.
 * - SidebarToggle FIRST — the sidebar reopen when closed, with its
 *   Electron traffic-light gutter (lh-closed-toggle). Host knowledge
 *   pickers omit the action and reserve only the overlapping native gutter.
 * - border-b border-border px-3, gap-3 rhythm.
 *
 * The consumer brings the title (font-title text-3xl tracking-tight) and
 * any right-side controls. THE TITLE LAW (owner round 11, 2026-10-05):
 * the serif title names a session or a registered plugin view (plugin UI
 * ruling, 2026-11-01); chrome-less creation surfaces (home, both /chat/new
 * drafts) and the chain table render NO title.
 * `drag={false}` is the one escape hatch —
 * chat's rename mode (app-region:drag would eat the mousedown that
 * exits the input; owner ask).
 *
 * THE OVERLAY TWIN OF THE MASK LAW (owner, 2026-09-29 night): app-region
 * subtraction resolves by DOM order, not z-index — a surface containing
 * a TopBar that COVERS other content (a full-bleed overlay) must be the
 * LAST child of its container, or later no-drag elements punch dead
 * zones through the bar (the chains-overlay bug: the graph chrome's
 * no-drag column killed drag over the counts/search/close area).
 *
 * AUTO-HIDE (fork, appearance.autoHideTopBar, browser only): the bar leaves
 * the layout and slides in over the content, so the content gets its 60px.
 * It shows while the pointer is at the top edge or on it, while something in
 * it has focus or an open menu, and on touch after scrolling back up or a tap
 * on the edge. The desktop window keeps the bar: it holds the window controls
 * and is the drag band (globals.css undoes the slot under .lh-electron).
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { SidebarToggle } from "@/components/sidebar";
import { useAppearance } from "@/components/settings/appearance";

/** How long the bar stays after the pointer has left it. */
const HIDE_DELAY_MS = 400;
/** How far a finger must scroll before the bar follows. */
const SCROLL_PX = 24;

/** Whether the auto-hidden bar is shown. `slot` wraps the edge strip and the bar. */
function useAutoHide(enabled: boolean, slot: RefObject<HTMLDivElement | null>, header: RefObject<HTMLElement | null>): boolean {
	const [shown, setShown] = useState(false);
	useEffect(() => {
		const wrap = slot.current, bar = header.current;
		if (!enabled || !wrap || !bar || document.documentElement.classList.contains("lh-electron")) return;
		const edge = wrap.querySelector<HTMLElement>(".lh-top-bar-edge");
		let timer: number | undefined;
		let inside = false;
		// Keyboard focus keeps the bar; the focus a mouse click leaves on a button does not, or one
		// click would pin the bar. A menu opened from the bar lives in a portal: leaving the bar for
		// it must not hide the bar.
		const held = () => {
			const focused = document.activeElement;
			return (focused instanceof Element && bar.contains(focused) && focused.matches(":focus-visible"))
				|| bar.querySelector('[aria-expanded="true"], [data-state="open"]') !== null;
		};
		const cancel = () => { window.clearTimeout(timer); timer = undefined; };
		const later = () => {
			cancel();
			const check = () => {
				if (inside) return;
				if (held()) { timer = window.setTimeout(check, HIDE_DELAY_MS); return; }
				setShown(false);
			};
			timer = window.setTimeout(check, HIDE_DELAY_MS);
		};
		const enter = (event: PointerEvent) => { if (event.pointerType === "touch") return; inside = true; cancel(); setShown(true); };
		const leave = (event: PointerEvent) => { if (event.pointerType === "touch") return; inside = false; later(); };
		const focusIn = (event: FocusEvent) => {
			if (event.target instanceof Element && event.target.matches(":focus-visible")) { cancel(); setShown(true); }
		};
		const focusOut = () => { if (!inside) later(); };
		const tap = (event: PointerEvent) => { if (event.pointerType === "touch") setShown(value => !value); };
		// A touch elsewhere puts it away again (a chat at its end cannot be scrolled further down).
		const touchElsewhere = (event: PointerEvent) => {
			if (event.pointerType === "touch" && event.target instanceof Node && !wrap.contains(event.target) && !held()) setShown(false);
		};
		// Touch has no hover: follow the scroll as a phone browser's address bar does.
		const tops = new WeakMap<EventTarget, number>();
		let up = 0, down = 0;
		const scroll = (event: Event) => {
			const target = event.target;
			if (!(target instanceof HTMLElement) || !wrap.parentElement?.contains(target) || !window.matchMedia("(hover: none)").matches) return;
			const before = tops.get(target);
			tops.set(target, target.scrollTop);
			if (before === undefined) return;
			const moved = target.scrollTop - before;
			if (moved > 0) { down += moved; up = 0; } else { up -= moved; down = 0; }
			if (up >= SCROLL_PX) setShown(true);
			else if (down >= SCROLL_PX && !held()) setShown(false);
		};
		wrap.addEventListener("pointerenter", enter);
		wrap.addEventListener("pointerleave", leave);
		bar.addEventListener("focusin", focusIn);
		bar.addEventListener("focusout", focusOut);
		edge?.addEventListener("pointerdown", tap);
		window.addEventListener("scroll", scroll, true);
		document.addEventListener("pointerdown", touchElsewhere, true);
		return () => {
			cancel();
			document.removeEventListener("pointerdown", touchElsewhere, true);
			wrap.removeEventListener("pointerenter", enter);
			wrap.removeEventListener("pointerleave", leave);
			bar.removeEventListener("focusin", focusIn);
			bar.removeEventListener("focusout", focusOut);
			edge?.removeEventListener("pointerdown", tap);
			window.removeEventListener("scroll", scroll, true);
		};
	}, [enabled, slot, header]);
	return enabled && shown;
}

export function TopBar({
	drag = true,
	onMouseDown,
	children,
	sidebarToggle = true,
	companionReveal,
}: {
	drag?: boolean;
	onMouseDown?: React.MouseEventHandler<HTMLElement>;
	children?: ReactNode;
	/** Picker/companion chrome: native clearance without another sidebar toggle. */
	sidebarToggle?: boolean;
	/** Optional host reveal, kept reachable ahead of overflowing main controls. */
	companionReveal?: ReactNode;
}) {
	const header = useRef<HTMLElement>(null);
	const slot = useRef<HTMLDivElement>(null);
	const { appearance: { autoHideTopBar } } = useAppearance();
	const shown = useAutoHide(autoHideTopBar, slot, header);
	const flow = useRef<HTMLDivElement>(null);
	const hasCompanionReveal = !!companionReveal;
	useLayoutEffect(() => {
		if (!header.current) return;
		const element = header.current;
		const rail = flow.current;
		let previousLeft: number | undefined, previousRight: number | undefined;
		const measure = () => {
			// Only an actually scrollable rail needs a native no-drag island.
			// Ordinary-width blank chrome remains a window drag strip.
			if (rail) rail.toggleAttribute("data-top-bar-overflow", rail.clientWidth > 0 && rail.scrollWidth > rail.clientWidth);
			const { left, right } = element.getBoundingClientRect();
			if (left === previousLeft && right === previousRight) return;
			previousLeft = left; previousRight = right;
			element.style.setProperty("--lh-header-left", `${left}px`);
			element.style.setProperty("--lh-header-right", `${right}px`);
		};
		measure();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
		observer?.observe(element);
		const observedChildren = new Set<Element>();
		const observeRailChildren = () => {
			if (!rail || !observer) return;
			for (const child of observedChildren) if (child.parentElement !== rail) { observer.unobserve?.(child); observedChildren.delete(child); }
			for (const child of rail.children) if (!observedChildren.has(child)) { observer.observe(child); observedChildren.add(child); }
		};
		if (rail) observer?.observe(rail);
		observeRailChildren();
		const Mutation = element.ownerDocument.defaultView?.MutationObserver;
		const mutations = rail && Mutation ? new Mutation(() => { observeRailChildren(); measure(); }) : null;
		if (rail) mutations?.observe(rail, { childList: true });
		window.addEventListener("resize", measure);
		window.addEventListener("scroll", measure, true);
		const offZoom = window.lh?.onZoom?.(measure);
		return () => {
			observer?.disconnect(); mutations?.disconnect(); offZoom?.();
			window.removeEventListener("resize", measure);
			window.removeEventListener("scroll", measure, true);
		};
	}, [sidebarToggle, hasCompanionReveal, autoHideTopBar]);
	const bar = (
		<header
			ref={header}
			onMouseDown={onMouseDown}
			className={`${drag ? "lh-drag " : ""}${sidebarToggle ? "" : "lh-native-window-clearance "}lh-wco-gutter flex h-15 shrink-0 select-none items-center gap-3 border-b border-border px-3${companionReveal ? " w-full min-w-0 max-w-full" : ""}`}
		>
			{companionReveal ? <>
				<div ref={flow} data-top-bar-flow="" className="contents">{sidebarToggle && <SidebarToggle />}{children}</div>
				{companionReveal}
			</> : <>{sidebarToggle && <SidebarToggle />}{children}</>}
		</header>
	);
	if (!autoHideTopBar) return bar;
	return (
		<div ref={slot} className="lh-top-bar-slot" data-shown={shown ? "true" : "false"} data-testid="top-bar-slot">
			<div className="lh-top-bar-edge" aria-hidden="true"><span /></div>
			{bar}
		</div>
	);
}
