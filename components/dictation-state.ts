"use client";

import { useSyncExternalStore } from "react";

// The keyboard chain needs a synchronous answer; settings also subscribe
// so the language control locks from connecting until cleanup completes.
let active = false;
let liveOwner: symbol | null = null;
const listeners = new Set<() => void>();

function notify() {
	for (const listener of listeners) listener();
}

export function isDictationActive(): boolean { return active; }

export function setDictationActive(next: boolean): void {
	if (active === next) return;
	active = next;
	notify();
}

// Live and dictation share a microphone, not Escape or settings semantics.
// Claim synchronously: a shortcut or separately mounted plugin can run before
// React commits the disabled controls. A stale release cannot end a newer call.
export function claimLiveMicrophone(): (() => void) | null {
	if (active || liveOwner) return null;
	const owner = Symbol("live-voice");
	liveOwner = owner;
	notify();
	return () => {
		if (liveOwner !== owner) return;
		liveOwner = null;
		notify();
	};
}

export function isLiveMicrophoneActive(): boolean { return liveOwner !== null; }

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

export function useDictationActive(): boolean {
	return useSyncExternalStore(subscribe, isDictationActive, () => false);
}

export function useLiveMicrophoneActive(): boolean {
	return useSyncExternalStore(subscribe, isLiveMicrophoneActive, () => false);
}
