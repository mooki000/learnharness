"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AudioLinesIcon, CheckIcon, ChevronDownIcon, Loader2Icon, MicIcon, MicOffIcon, PauseIcon, PlayIcon, SquareIcon, XIcon } from "lucide-react";
import {
	DEFAULT_LIVE_VOICE, isLiveVoice, LIVE_VOICES, sanitizeLiveTranscript, upsertLiveTranscript,
	type LiveAvailability, type LiveClientEvent, type LivePhase, type LiveRequest, type LiveTranscriptEntry, type LiveVoiceId,
} from "@/src/core";
import { Hint } from "@/components/ui/hint";
import { MenuShell } from "@/components/menu-shell";
import { useSettingsDialog } from "@/components/settings/settings-dialog";
import { useSettingsSaved } from "@/components/settings-signal";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { claimLiveMicrophone } from "@/components/dictation-state";

const ICE_GATHER_TIMEOUT_MS = 2_000, OUTPUT_ACTIVE_THRESHOLD = 0.015, OUTPUT_HOLD_MS = 400, RETRY_MS = 500;
const VOICE_KEY = "lh-live-voice-openai";
export const LIVE_VOICE_NOT_CONNECTED = "Live Voice needs an OpenAI API key";
const QUIET_END = "The call ended after ten quiet minutes.";

/** Anything on the page that plays or records audio says so with this event, so that an open
 * call neither listens to it nor talks over it: `{ id, active }`, one id per source. */
export const PAGE_AUDIO_EVENT = "lh:page-audio";

export interface LiveVoiceController {
	available: boolean;
	phase: LivePhase;
	active: boolean;
	paused: boolean;
	muted: boolean;
	voice: LiveVoiceId;
	transcriptHistory: readonly LiveTranscriptEntry[];
	/** What the voice asked the lesson for and the screen is not free for yet. */
	waiting: LiveRequest | null;
	cancelWaiting: () => Promise<void>;
	error: string | null;
	setVoice: (voice: LiveVoiceId) => void;
	start: () => Promise<void>;
	stop: () => Promise<void>;
	togglePause: () => Promise<void>;
	toggleMute: () => void;
	clearError: () => void;
	clearTranscript: () => Promise<void>;
}

function savedVoice(): LiveVoiceId {
	try {
		const saved = window.localStorage.getItem(VOICE_KEY);
		if (isLiveVoice(saved)) return saved;
	} catch { /* the default works without storage */ }
	return DEFAULT_LIVE_VOICE;
}

function iceGathered(pc: RTCPeerConnection): Promise<void> {
	if (pc.iceGatheringState === "complete") return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => { clearTimeout(timer); pc.removeEventListener("icegatheringstatechange", check); resolve(); };
		const check = () => { if (pc.iceGatheringState === "complete") done(); };
		const timer = setTimeout(done, ICE_GATHER_TIMEOUT_MS);
		pc.addEventListener("icegatheringstatechange", check);
	});
}

function startError(error: unknown): string {
	const name = error instanceof Error ? error.name : "";
	if (name === "NotAllowedError" || name === "SecurityError") return "Microphone permission denied.";
	if (name === "NotFoundError" || name === "DevicesNotFoundError") return "No microphone found.";
	if (name === "NotReadableError" || name === "TrackStartError") return "Microphone is busy or unavailable.";
	return error instanceof Error && error.message ? error.message : "Could not start Live Voice.";
}

/** The browser's end of one call: microphone, peer connection, speaker and the level meter. */
interface Line {
	pc: RTCPeerConnection;
	mic: MediaStream;
	speaker: HTMLAudioElement;
	meter?: AudioContext;
	timers: Set<ReturnType<typeof setInterval>>;
	events?: EventSource;
	liveId?: string;
}

export function useLiveVoice({ chatId, onBeforeStart }: { chatId: string; onBeforeStart?: () => void }): LiveVoiceController {
	const liveUrl = `/api/chats/${encodeURIComponent(chatId)}/live`;
	/** Unknown until the server has said so; a press on Live then finds out. */
	const [available, setAvailable] = useState(true);
	const [voice, setVoiceState] = useState<LiveVoiceId>(DEFAULT_LIVE_VOICE);
	const [phase, setPhase] = useState<LivePhase>("idle");
	const [speaking, setSpeaking] = useState(false);
	const [quiet, setQuiet] = useState({ paused: false, muted: false, held: false });
	const [record, setRecord] = useState<{ chatId: string; entries: LiveTranscriptEntry[]; waiting: LiveRequest | null }>({ chatId, entries: [], waiting: null });
	const [error, setError] = useState<string | null>(null);

	const line = useRef<Line | null>(null);
	/** Goes up with every start and stop, so a late answer of an older one changes nothing. */
	const attempt = useRef(0);
	const releaseMicrophone = useRef<(() => void) | null>(null);
	const quietRef = useRef(quiet);
	const pageAudio = useRef(new Set<string>());
	/** Pause and hold reach the server one after the other. */
	const changes = useRef(Promise.resolve(true));

	const applyQuiet = useCallback((next: Partial<typeof quiet>) => {
		const { paused, muted, held } = quietRef.current = { ...quietRef.current, ...next };
		setQuiet(quietRef.current);
		const { mic, speaker } = line.current ?? {};
		for (const track of mic?.getAudioTracks() ?? []) track.enabled = !paused && !muted && !held;
		if (speaker) speaker.muted = paused || held;
		if (paused || held) setSpeaking(false);
	}, []);
	/** Says how the call stands now, whole and until it arrives: a release that gets lost would leave it on hold. */
	const tellServer = useCallback(() => {
		const liveId = line.current?.liveId;
		return changes.current = changes.current.then(async () => {
			for (let wait = RETRY_MS; liveId && line.current?.liveId === liveId; wait *= 2) {
				const { paused, held } = quietRef.current;
				const response = await fetch(liveUrl, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ liveId, paused, held }) }).catch(() => null);
				if (response?.ok) return true;
				if (response?.status === 404 || wait > RETRY_MS * 16) return false;
				await new Promise((resolve) => setTimeout(resolve, wait));
			}
			return false;
		});
	}, [liveUrl]);

	useEffect(() => { setVoiceState(savedVoice()); }, []);
	const setVoice = useCallback((next: LiveVoiceId) => {
		setVoiceState(next);
		try { window.localStorage.setItem(VOICE_KEY, next); } catch { /* kept for this page */ }
	}, []);

	const refreshAvailability = useCallback(async () => {
		const response = await fetch("/api/live/status", { cache: "no-store" }).catch(() => null);
		if (response?.ok) setAvailable((await response.json() as LiveAvailability).available);
	}, []);
	useEffect(() => { void refreshAvailability(); }, [refreshAvailability]);
	useServerResync(refreshAvailability);
	useSettingsSaved((section) => { if (section === "agent" || section === "keys") void refreshAvailability(); });

	const refreshRecord = useCallback(async () => {
		const response = await fetch(liveUrl, { cache: "no-store" }).catch(() => null);
		if (!response?.ok) return;
		const saved = await response.json() as { transcript?: unknown; waiting?: LiveRequest | null };
		setRecord((old) => {
			// During a call the event stream is ahead of what is saved.
			const live = old.chatId === chatId && line.current ? old.entries : [];
			return { chatId, waiting: saved.waiting ?? null, entries: live.reduce((all, entry) => upsertLiveTranscript(all, entry), sanitizeLiveTranscript(saved.transcript, { markFinal: !line.current })) };
		});
	}, [chatId, liveUrl]);
	useEffect(() => { void refreshRecord(); }, [refreshRecord]);
	useServerEvent("record-changed", (event) => { if (event.chatId === chatId) void refreshRecord(); });
	useServerEvent("turn-settled", (event) => { if (event.chatId === chatId) void refreshRecord(); });
	useServerResync(refreshRecord);

	const hangUp = useCallback((keepMicrophone = false) => {
		attempt.current++;
		const old = line.current;
		line.current = null;
		setPhase("idle");
		setSpeaking(false);
		quietRef.current = { paused: false, muted: false, held: false };
		setQuiet(quietRef.current);
		if (!keepMicrophone) { releaseMicrophone.current?.(); releaseMicrophone.current = null; }
		if (!old) return Promise.resolve();
		for (const timer of old.timers) clearInterval(timer);
		old.events?.close();
		old.pc.ontrack = old.pc.onconnectionstatechange = null;
		old.pc.close();
		for (const track of old.mic.getTracks()) track.stop();
		old.speaker.pause();
		old.speaker.srcObject = null;
		void old.meter?.close().catch(() => {});
		return old.liveId ? fetch(`${liveUrl}?liveId=${encodeURIComponent(old.liveId)}`, { method: "DELETE", keepalive: true }).then(() => {}, () => {}) : Promise.resolve();
	}, [liveUrl]);
	const stop = useCallback(() => hangUp(), [hangUp]);

	useEffect(() => {
		const leave = () => { void hangUp(); };
		window.addEventListener("beforeunload", leave);
		return () => { window.removeEventListener("beforeunload", leave); leave(); };
	}, [hangUp]);

	const connect = useCallback(async () => {
		const mine = ++attempt.current;
		const over = () => attempt.current !== mine;
		setError(null);
		setPhase("connecting");
		try {
			const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
			if (over()) { for (const track of mic.getTracks()) track.stop(); return; }
			const pc = new RTCPeerConnection(), speaker = new Audio();
			speaker.autoplay = true;
			const current: Line = line.current = { pc, mic, speaker, timers: new Set() };
			for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
			pc.createDataChannel("oai-events");
			pc.ontrack = (event) => {
				const remote = event.streams[0] ?? new MediaStream([event.track]);
				speaker.srcObject = remote;
				void speaker.play().catch(() => {});
				watchLevel(current, remote, () => {
					if (over() || speaker.muted) return;
					setSpeaking(true);
				}, () => { if (!over()) setSpeaking(false); });
			};
			pc.onconnectionstatechange = () => {
				if (over() || pc.connectionState !== "failed") return;
				setError("The Live Voice connection dropped.");
				void hangUp();
			};
			await pc.setLocalDescription(await pc.createOffer());
			await iceGathered(pc);
			if (over()) return;
			const response = await fetch(liveUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sdpOffer: pc.localDescription?.sdp, voice: savedVoice() }) });
			const started = await response.json().catch(() => ({})) as { liveId?: string; sdpAnswer?: string; error?: string };
			if (!response.ok || !started.liveId || !started.sdpAnswer) throw new Error(started.error || `Live Voice failed (${response.status}).`);
			current.liveId = started.liveId;
			// Ended while it was starting: the server's half still has to go.
			if (over()) { void fetch(`${liveUrl}?liveId=${encodeURIComponent(started.liveId)}`, { method: "DELETE", keepalive: true }).catch(() => {}); return; }
			await pc.setRemoteDescription({ type: "answer", sdp: started.sdpAnswer });
			if (over()) return;
			const events = current.events = new EventSource(`${liveUrl}?liveId=${encodeURIComponent(started.liveId)}`);
			events.onmessage = ({ data }) => {
				if (over()) return;
				const event = JSON.parse(data) as LiveClientEvent;
				if (event.type === "phase") setPhase(event.phase);
				else if (event.type === "transcript") setRecord((old) => ({ ...old, chatId, entries: upsertLiveTranscript(old.chatId === chatId ? old.entries : [], event.entry) }));
				else if (event.type === "error") setError(event.message);
				else {
					if (event.quiet) setError(QUIET_END);
					void hangUp();
				}
			};
			events.onerror = () => { if (!over() && events.readyState === EventSource.CLOSED) void hangUp(); };
			setPhase("listening");
			// A clip can already be playing when the call comes up.
			if (pageAudio.current.size) { applyQuiet({ held: true }); void tellServer(); }
		} catch (cause) {
			if (over()) return;
			setError(startError(cause));
			void hangUp();
		}
	}, [applyQuiet, chatId, hangUp, liveUrl, tellServer]);

	const start = useCallback(async () => {
		if (releaseMicrophone.current) return;
		if (typeof RTCPeerConnection === "undefined" || !navigator.mediaDevices?.getUserMedia) {
			setError("Live Voice needs a browser with microphone and WebRTC support.");
			return;
		}
		onBeforeStart?.();
		releaseMicrophone.current = claimLiveMicrophone();
		if (releaseMicrophone.current) await connect();
	}, [connect, onBeforeStart]);

	const togglePause = useCallback(async () => {
		if (!line.current?.liveId) return;
		const paused = !quietRef.current.paused;
		applyQuiet({ paused });
		const mine = attempt.current;
		// The call may be gone after a long pause; then Resume starts a new one, which goes on from the transcript.
		if (!await tellServer() && !paused && attempt.current === mine) {
			void hangUp(true);
			await connect();
		}
	}, [applyQuiet, connect, hangUp, tellServer]);
	const toggleMute = useCallback(() => applyQuiet({ muted: !quietRef.current.muted }), [applyQuiet]);

	useEffect(() => {
		const sources = pageAudio.current;
		const onPageAudio = (event: Event) => {
			const { id, active } = (event as CustomEvent<{ id?: unknown; active?: unknown }>).detail ?? {};
			if (typeof id !== "string") return;
			if (active) sources.add(id); else sources.delete(id);
			const held = sources.size > 0;
			if (!line.current?.liveId || held === quietRef.current.held) return;
			applyQuiet({ held });
			void tellServer();
		};
		window.addEventListener(PAGE_AUDIO_EVENT, onPageAudio);
		return () => { window.removeEventListener(PAGE_AUDIO_EVENT, onPageAudio); };
	}, [applyQuiet, tellServer]);

	const cancelWaiting = useCallback(async () => {
		const id = record.waiting?.id;
		if (id) await fetch(liveUrl, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cancel: id }) }).catch(() => {});
		await refreshRecord();
	}, [liveUrl, record.waiting?.id, refreshRecord]);
	const clearTranscript = useCallback(async () => {
		const response = await fetch(`${liveUrl}?clearTranscript=1`, { method: "DELETE" }).catch(() => null);
		if (!response?.ok) setError("Could not clear the transcript.");
		await refreshRecord();
	}, [liveUrl, refreshRecord]);

	const active = phase !== "idle";
	const shown: LivePhase = !active || phase === "connecting" ? phase
		: quiet.paused ? "paused" : quiet.held ? "held" : quiet.muted ? "muted" : speaking ? "speaking" : phase;
	const mine = record.chatId === chatId;
	return {
		available, phase: shown, active, paused: quiet.paused, muted: quiet.muted, voice, error,
		transcriptHistory: mine ? record.entries : [], waiting: mine ? record.waiting : null,
		cancelWaiting, setVoice, start, stop, togglePause, toggleMute, clearError: useCallback(() => setError(null), []), clearTranscript,
	};
}

/** Tells speech from silence in what the voice sends. Optional: without it the call still works. */
function watchLevel(line: Line, remote: MediaStream, onSpeech: () => void, onSilence: () => void) {
	try {
		const meter = line.meter = new AudioContext(), analyser = meter.createAnalyser();
		analyser.fftSize = 256;
		meter.createMediaStreamSource(remote).connect(analyser);
		const samples = new Float32Array(analyser.fftSize);
		let last = 0;
		line.timers.add(setInterval(() => {
			analyser.getFloatTimeDomainData(samples);
			const level = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
			if (level > OUTPUT_ACTIVE_THRESHOLD) { last = Date.now(); onSpeech(); }
			else if (last && Date.now() - last > OUTPUT_HOLD_MS) { last = 0; onSilence(); }
		}, 100));
	} catch { /* no meter */ }
}

function phaseLabel(phase: LivePhase): string {
	switch (phase) {
		case "connecting": return "Connecting…";
		case "paused": return "Paused";
		case "held": return "On hold";
		case "working": return "Thinking…";
		case "speaking": return "Speaking";
		case "muted": return "Muted";
		case "listening": return "Listening";
		case "error": return "Error";
		default: return "Live";
	}
}

export function LiveVoiceBar({ live, disabled = false }: { live: LiveVoiceController; disabled?: boolean }) {
	const { phase, active, paused, muted, voice, transcriptHistory, error, setVoice, start, stop, togglePause, toggleMute, clearError } = live;
	const { open: openSettings } = useSettingsDialog();
	const [menuOpen, setMenuOpen] = useState(false);
	const pickerRef = useRef<HTMLButtonElement>(null);
	const voiceLabel = LIVE_VOICES.find((option) => option.value === voice)!.label;
	const hasHistory = transcriptHistory.length > 0;

	if (!active) {
		const action = hasHistory ? "Resume live voice" : "Start live voice";
		const idleHint = `${error ?? (live.available ? hasHistory ? `${action} — goes on from the transcript` : action : LIVE_VOICE_NOT_CONNECTED)} · ${voiceLabel}`;
		return (
			<div
				className={`flex min-w-0 items-center ${error ? "max-w-[65%]" : "max-w-full shrink-0"}`}
				data-testid="live-voice-idle"
			>
				<Hint label={idleHint} side="top">
					<button
						type="button"
						disabled={disabled}
						onClick={() => {
							if (!live.available) {
								clearError();
								openSettings("keys");
							} else {
								void start();
							}
						}}
						aria-label={error ? `Live voice: ${error}` : action}
						data-testid="live-voice-toggle"
						className="flex h-7 min-w-0 items-center justify-center gap-1.5 rounded-l-md border border-border/50 bg-card/50 px-2.5 text-xs text-muted-foreground/70 shadow-lg backdrop-blur transition-colors hover:border-border hover:text-muted-foreground disabled:opacity-50"
					>
						<AudioLinesIcon className="size-3.5 shrink-0" />
						<span className="max-w-[9rem] truncate whitespace-nowrap @max-[9rem]/voice:hidden">{error ?? (hasHistory ? "Resume" : "Live")}</span>
					</button>
				</Hint>
				<Hint label={`Voice: ${voiceLabel}`} side="top">
					<button
						type="button"
						ref={pickerRef}
						disabled={disabled}
						aria-label={`Choose live voice (${voiceLabel})`}
						aria-expanded={menuOpen}
						data-testid="live-voice-picker"
						onClick={() => setMenuOpen((o) => !o)}
						className="flex h-7 shrink-0 items-center justify-center rounded-r-md border border-l-0 border-border/50 bg-card/50 px-1.5 text-xs text-muted-foreground/70 shadow-lg backdrop-blur transition-colors hover:border-border hover:text-muted-foreground disabled:opacity-50"
					>
						<ChevronDownIcon className="size-3" />
					</button>
				</Hint>
				{menuOpen && (
					<MenuShell
						anchorRef={pickerRef}
						testid="live-voice-menu"
						preferredSide="up"
						fitViewport
						dismissOutside
						onClose={(reason) => {
							setMenuOpen(false);
							if (reason === "escape") pickerRef.current?.focus({ preventScroll: true });
							return "closed";
						}}
						menuClass="w-max min-w-36 rounded-xl border bg-card p-1 text-xs shadow-xl"
					>
						<div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
							Voice
						</div>
						{LIVE_VOICES.map((option) => (
							<button
								key={option.value}
								type="button"
								aria-pressed={option.value === voice}
								onClick={() => {
									setVoice(option.value);
									setMenuOpen(false);
								}}
								className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-foreground transition-colors hover:bg-accent"
							>
								<span>{option.label}</span>
								{option.value === voice && <CheckIcon className="size-3 text-muted-foreground" />}
							</button>
						))}
					</MenuShell>
				)}
			</div>
		);
	}

	return (
		<div
			data-testid="live-voice-bar"
			className="@container flex h-7 w-full min-w-0 flex-1 items-center justify-between gap-1.5 overflow-hidden rounded-md border border-border/60 bg-card/80 px-2 text-xs shadow-lg backdrop-blur"
		>
			<div
				className="flex min-w-0 flex-1 items-center gap-1.5"
				title={phase === "held" ? "On hold while the page plays or records audio" : `${phaseLabel(phase)} · ${voiceLabel}`}
			>
				<span
					aria-hidden
					className={`size-1.5 shrink-0 rounded-full ${
						phase === "connecting" || phase === "working"
							? "animate-pulse bg-amber-500"
							: phase === "paused" || phase === "held"
								? "bg-amber-500/80"
								: phase === "speaking"
									? "animate-pulse bg-emerald-500"
									: phase === "muted"
										? "bg-muted-foreground/50"
										: "animate-pulse bg-sky-500"
					}`}
				/>
				<span className="truncate font-medium text-foreground" data-testid="live-voice-phase">
					{phaseLabel(phase)}
				</span>
				<span className="hidden min-w-0 truncate text-muted-foreground/70 @[322px]:inline">
					· {voiceLabel}
				</span>
			</div>
			<div className="flex shrink-0 items-center gap-1">
				<Hint label={paused ? "Resume live voice" : "Pause live voice"} side="top">
					<button
						type="button"
						disabled={phase === "connecting"}
						onClick={() => void togglePause()}
						aria-label={paused ? "Resume live voice" : "Pause live voice"}
						data-testid="live-voice-pause"
						className={`flex h-5 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded px-1.5 transition-colors disabled:opacity-50 ${
							paused
								? "bg-amber-500/15 font-medium text-amber-600 hover:bg-amber-500/25 dark:text-amber-400"
								: "text-muted-foreground hover:bg-accent hover:text-foreground"
						}`}
					>
						{paused ? <PlayIcon className="size-2.5 shrink-0 fill-current" /> : <PauseIcon className="size-3 shrink-0" />}
						<span className="hidden @[250px]:inline">{paused ? "Resume" : "Pause"}</span>
					</button>
				</Hint>
				<Hint label={muted ? "Unmute microphone" : "Mute microphone"} side="top">
					<button
						type="button"
						disabled={phase === "connecting"}
						onClick={toggleMute}
						aria-label={muted ? "Unmute microphone" : "Mute microphone"}
						data-testid="live-voice-mute"
						className={`flex h-5 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded px-1.5 transition-colors disabled:opacity-50 ${
							muted
								? "bg-accent font-medium text-destructive hover:bg-accent/80"
								: "text-muted-foreground hover:bg-accent hover:text-foreground"
						}`}
					>
						{phase === "connecting" ? (
							<Loader2Icon className="size-3 shrink-0 animate-spin" />
						) : muted ? (
							<MicOffIcon className="size-3 shrink-0 text-destructive" />
						) : (
							<MicIcon className="size-3 shrink-0" />
						)}
						<span className="hidden @[250px]:inline">{muted ? "Unmute" : "Mute"}</span>
					</button>
				</Hint>
				<Hint label="End live voice" side="top">
					<button
						type="button"
						onClick={() => void stop()}
						aria-label="End live voice"
						data-testid="live-voice-stop"
						className="flex h-5 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded bg-destructive/10 px-1.5 font-medium text-destructive transition-colors hover:bg-destructive/20"
					>
						<SquareIcon className="size-2.5 shrink-0 fill-current" />
						<span className="hidden @[168px]:inline">End</span>
					</button>
				</Hint>
			</div>
		</div>
	);
}

export function LiveVoiceError({ live }: { live: LiveVoiceController }) {
	return <div role="alert" data-testid="live-error-strip"
		className="pointer-events-auto mb-2 flex items-center gap-2 rounded-xl border border-destructive/40 bg-card/90 px-3 py-1.5 text-xs text-destructive shadow-sm backdrop-blur">
		<AudioLinesIcon className="size-3.5 shrink-0" />
		<p className="min-w-0 flex-1 break-words">{live.error}</p>
		<button type="button" onClick={live.clearError} aria-label="Dismiss live voice error"
			className="flex size-5 shrink-0 items-center justify-center rounded text-destructive/80 hover:bg-destructive/10 hover:text-destructive">
			<XIcon className="size-3" />
		</button>
	</div>;
}
