import { WebSocket as UndiciWebSocket } from "undici";
import type { LiveVoiceId } from "../../core/contracts/live.ts";
import { LIVE_SESSIONS_URL, parseEvent, sessionAnswer, sessionRequest, type LiveWireEvent } from "./openai.ts";

const ATTACH_TRIES = 5, ATTACH_TIMEOUT_MS = 15_000, CLOSE_WAIT_MS = 1_500;
const OPEN = 1;

export interface LiveSocket {
	readonly readyState: number;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onerror: ((event: unknown) => void) | null;
	onclose: ((event: { code: number; reason?: string }) => void) | null;
	send(data: string): void;
	close(code?: number, reason?: string): void;
}

export class LiveSignalingError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
		this.name = "LiveSignalingError";
	}
}

export interface LiveTransportOptions {
	apiKey: string;
	sdpOffer: string;
	instructions: string;
	voice: LiveVoiceId;
	signal?: AbortSignal;
	fetch?: typeof globalThis.fetch;
	createSocket?: (url: string, headers: Record<string, string>) => LiveSocket;
	onEvent: (event: LiveWireEvent) => void;
}
export type LiveCall = Pick<LiveTransport, "connect" | "send" | "close" | "sdpAnswer">;

/** One GPT Live call: the browser carries the audio, this attaches the private event line. */
export class LiveTransport {
	private readonly headers: Record<string, string>;
	private socket?: LiveSocket;
	private answer?: string;
	private state: "idle" | "connecting" | "connected" | "closing" | "closed" = "idle";
	private closing?: Promise<void>;
	private remoteClosed = false;
	private drained?: () => void;
	private readonly onAbort = () => { void this.close(); };

	constructor(private readonly options: LiveTransportOptions) {
		this.headers = { Authorization: `Bearer ${options.apiKey}` };
	}

	get sdpAnswer(): string | undefined { return this.answer; }

	async connect(): Promise<void> {
		const { signal, sdpOffer, instructions, voice } = this.options;
		signal?.throwIfAborted();
		if (sdpOffer.length > 64_000 || !/^m=audio /m.test(sdpOffer) || /^m=(?!audio |application )/m.test(sdpOffer)) {
			throw new LiveSignalingError(400, "Live Voice needs an audio-only WebRTC offer.");
		}
		this.state = "connecting";
		signal?.addEventListener("abort", this.onAbort, { once: true });
		try {
			const timeout = AbortSignal.timeout(15_000);
			const response = await (this.options.fetch ?? globalThis.fetch)(LIVE_SESSIONS_URL, {
				method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
				headers: { ...this.headers, "Content-Type": "application/json" },
				body: JSON.stringify(sessionRequest(sdpOffer, instructions, voice)),
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new LiveSignalingError(response.status, `GPT Live did not start (${response.status}). Check the OpenAI API key and credits in Providers.`);
			}
			const session = sessionAnswer(await response.json().catch(() => null));
			if (!session) throw new LiveSignalingError(502, "GPT Live returned no valid audio session.");
			this.answer = session.answer;
			await this.attach(`${LIVE_SESSIONS_URL.replace("https:", "wss:")}/${session.id}/attach`);
			signal?.throwIfAborted();
		} catch (error) {
			await this.close();
			throw error;
		}
		this.state = "connected";
		// The POST has already started the call; the event line replays only its last seconds.
		this.options.onEvent({ type: "started" });
	}

	private async attach(url: string): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			this.options.signal?.throwIfAborted();
			try { return await this.open(url); }
			catch (error) {
				if (attempt === ATTACH_TRIES) throw error;
				await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
			}
		}
	}

	private open(url: string): Promise<void> {
		const socket = this.options.createSocket?.(url, this.headers) ?? new UndiciWebSocket(url, { headers: this.headers }) as unknown as LiveSocket;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let opened = false;
		const fail = (message: string) => {
			clearTimeout(timer);
			reject(new Error(message));
			try { socket.close(1000, "not attached"); } catch { /* never opened */ }
		};
		const timer = setTimeout(() => fail("The GPT Live event line timed out."), ATTACH_TIMEOUT_MS);
		timer.unref?.();
		socket.onopen = () => {
			clearTimeout(timer);
			if (this.state !== "connecting") { fail("The call was closed."); return; }
			opened = true;
			this.socket = socket;
			resolve();
		};
		socket.onmessage = ({ data }) => {
			if (typeof data !== "string" || this.state === "closed") return;
			const event = parseEvent(data);
			if (!event) return;
			if (event.type === "closed") { this.remoteClosed = true; this.drained?.(); }
			// While hanging up only the last words still matter.
			if (this.state === "closing" && event.type !== "speech") return;
			try { this.options.onEvent(event); } catch (error) { console.error("[live] event handler failed:", error); }
		};
		socket.onerror = () => { if (!opened) fail("The GPT Live event line could not be opened."); };
		socket.onclose = () => {
			if (!opened) { fail("The GPT Live event line closed before it opened."); return; }
			this.drained?.();
			this.socket = undefined;
			if (this.state === "connecting" || this.state === "connected") this.options.onEvent({ type: "error", message: "The Live Voice connection dropped." });
		};
		return promise;
	}

	/** False when the call is over: an update that comes too late is dropped, not an error. */
	send(payload: object): boolean {
		if (this.state !== "connected" || this.socket?.readyState !== OPEN) return false;
		this.socket.send(JSON.stringify(payload));
		return true;
	}

	/** Hangs up and waits a moment for the last words. */
	close(): Promise<void> {
		return this.closing ??= (async () => {
			const wasConnected = this.state === "connected";
			this.state = "closing";
			this.options.signal?.removeEventListener("abort", this.onAbort);
			if (wasConnected && !this.remoteClosed && this.socket?.readyState === OPEN) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, CLOSE_WAIT_MS);
					timer.unref?.();
					this.drained = () => { clearTimeout(timer); resolve(); };
					this.socket!.send(JSON.stringify({ type: "session.close" }));
				});
			}
			this.state = "closed";
			try { this.socket?.close(1000, "done"); } catch { /* already closed */ }
			this.socket = undefined;
		})();
	}
}
