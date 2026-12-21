import assert from "node:assert/strict";
import test from "node:test";
import { newAnswerResult, newPlanBlockMessage, newThinkingMessage, type LhMessage } from "../src/core/native-messages.ts";
import type { PlanTree } from "../src/core/contracts/plan.ts";
import { sanitizeLiveTranscript, upsertLiveTranscript, type LiveClientEvent, type LiveTranscriptEntry } from "../src/core/contracts/live.ts";
import { sideChatLessonDocument } from "../src/core/side-chat.ts";
import { questionDisplayOptions } from "../src/core/question-core.ts";
import {
	CODEX_LIVE_SIGNALING_URL,
	DELEGATION_CHUNK_MAX_BYTES,
	LIVE_SESSION_SEED_MAX_TOKENS,
	LIVE_SUBJECT_NOTES_MAX_TOKENS,
	buildCodexSidebandUrl,
	buildFallbackAttestation,
	buildTutorLiveInstructions,
	buildTutorLiveSessionSeed,
	chunkUtf8,
	estimateLiveContextTokens,
	extractAccountIdFromJwt,
	extractCallIdFromLocation,
	parseLiveWireEvent,
	type LiveWireEvent,
} from "../src/server/live/protocol.ts";
import {
	extractAssistantCommentary,
	extractLiveSessionContext,
	extractPriorVoiceTurns,
	extractTurnSpokenSummary,
	resolveSpokenInput,
} from "../src/server/live/speech-extract.ts";
import {
	LiveTransport,
	resolveLiveEndpointConfig,
	type LiveSidebandSocket,
} from "../src/server/live/transport.ts";
import { createLiveSessionManager, LiveSessionError, type LiveSessionDeps } from "../src/server/live/session-manager.ts";
import { gatherLiveContext, livePluginNote } from "../src/server/plugin-live-context.ts";
import { handoffContext, spokenHandoff } from "../src/core/live-handoff.ts";
const FAKE_JWT = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({
	"https://api.openai.com/auth": { chatgpt_account_id: "acct_live_123" },
})).toString("base64url")}.sig`;

function assistantMessage(content: Extract<LhMessage, { role: "assistant" }>["content"], stopReason: "stop" | "toolUse" | "error" = "stop", errorMessage?: string): LhMessage {
	return {
		id: "msg_a1",
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic-subscription",
		model: "claude-opus-4-6",
		content,
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

class FakeSocket implements LiveSidebandSocket {
	readyState = 0;
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	onclose: ((event: { code: number; reason?: string }) => void) | null = null;
	sent: string[] = [];
	closed = false;

	open() {
		this.readyState = 1;
		this.onopen?.({});
	}
	receive(payload: object | string) {
		this.onmessage?.({ data: typeof payload === "string" ? payload : JSON.stringify(payload) });
	}
	send(data: string) {
		this.sent.push(data);
	}
	close(code = 1000, reason = "") {
		if (this.closed) return;
		this.closed = true;
		this.readyState = 3;
		this.onclose?.({ code, reason });
	}
}

test("chunkUtf8 respects 500-byte UTF-8 boundaries for Japanese text and surrogate pairs", () => {
	const japanese = "日本語のて形の活用を練習しましょう。食べますは食べてになります。".repeat(25) + "🇯🇵✨";
	const chunks = chunkUtf8(japanese, DELEGATION_CHUNK_MAX_BYTES);
	assert(chunks.length > 1);
	for (const chunk of chunks) {
		assert(Buffer.byteLength(chunk, "utf8") <= DELEGATION_CHUNK_MAX_BYTES);
	}
	assert.equal(chunks.join(""), japanese);
});

test("protocol parses wire events, extracts JWT accountId and rtc call IDs, and builds CBOR attestation", () => {
	assert.equal(extractAccountIdFromJwt(FAKE_JWT), "acct_live_123");
	assert.equal(extractAccountIdFromJwt("not-a-jwt"), undefined);
	assert.equal(extractCallIdFromLocation("https://chatgpt.com/backend-api/codex/realtime/calls/rtc_abc123?x=1"), "rtc_abc123");
	assert.equal(buildCodexSidebandUrl("rtc_abc123"), "wss://api.openai.com/v1/live/rtc_abc123");

	const att = JSON.parse(buildFallbackAttestation("00000000-0000-4000-8000-000000000001")) as { v: number; s: number; t: string };
	assert.equal(att.v, 1);
	assert.equal(att.s, 0);
	assert(att.t.startsWith("v1."));

	const delegation = parseLiveWireEvent(JSON.stringify({
		type: "delegation.created",
		item: { type: "delegation", target: "client", id: "del_1", content: [{ type: "input_text", text: "こんにちは" }] },
	}));
	assert.deepEqual(delegation, {
		type: "delegation.created",
		item: { type: "delegation", target: "client", id: "del_1", content: [{ type: "input_text", text: "こんにちは" }] },
	});
	assert.deepEqual(parseLiveWireEvent('{"type":"turn.done","turn":{"role":"user","transcript":"ありがとう"}}'), {
		type: "turn.done",
		turn: { role: "user", transcript: "ありがとう" },
	});
	assert.equal(parseLiveWireEvent("{bad json"), null);
});

test("speech extraction reads send_to_user and posed quizzes in display order without leaking answers", () => {
	const options = [
		{ label: "食べて", value: "tabete" },
		{ label: "食べって", value: "tabette" },
		{ label: "食べんで", value: "tabende" },
	];
	const msg = assistantMessage([
		{ type: "toolCall", id: "call_send", name: "send_to_user", arguments: { message: "Ichidan verbs drop る and add て." } },
		{
			type: "toolCall",
			id: "call_quiz_1",
			name: "quiz",
			arguments: {
				type: "check",
				nodeId: "te-form",
				question: "What is the て-form of 食べる?",
				options,
				correctAnswer: "tabete",
				explanation: "食べる is an ichidan verb, so drop る and add て.",
			},
		},
	], "toolUse");

	assert.equal(extractAssistantCommentary(msg), "Ichidan verbs drop る and add て.");

	const summary = extractTurnSpokenSummary([msg]);
	assert(summary.includes("Ichidan verbs drop る and add て."));
	assert(summary.includes("What is the て-form of 食べる?"));
	assert(!summary.includes("食べる is an ichidan verb"), "must never leak quiz explanation");

	const displayed = questionDisplayOptions(options, "quiz", false, "call_quiz_1");
	const firstLetter = Object.keys(displayed.optionOrder!)[0]!;
	assert(summary.includes(`${firstLetter}. ${displayed.options[0]!.label}`), "option order must match client seeded shuffle");
});

test("resolveSpokenInput grades spoken quiz picks, free-recall explain answers, and Japanese don't-know", () => {
	const options = [
		{ label: "食べて", value: "tabete" },
		{ label: "食べって", value: "tabette" },
	];
	const quizCall = assistantMessage([
		{
			type: "toolCall",
			id: "call_quiz_2",
			name: "quiz",
			arguments: {
				type: "check",
				nodeId: "te-form",
				question: "Choose the て-form of 食べる",
				options,
				correctAnswer: "tabete",
				explanation: "Ichidan rule.",
			},
		},
	], "toolUse");

	const displayed = questionDisplayOptions(options, "quiz", false, "call_quiz_2");
	const correctIdx = displayed.options.findIndex((o) => o.value === "tabete");
	const correctLetter = Object.keys(displayed.optionOrder!)[correctIdx]!;

	const picked = resolveSpokenInput([quizCall], `Option ${correctLetter}`);
	assert.equal(picked.kind, "answer");
	if (picked.kind === "answer") {
		assert.equal(picked.toolCallId, "call_quiz_2");
		assert.equal(picked.answer.correct, true);
		assert.equal(picked.answer.answers[0]?.value, "tabete");
	}

	const idk = resolveSpokenInput([quizCall], "わかりません");
	assert.equal(idk.kind, "answer");
	if (idk.kind === "answer") {
		assert.equal(idk.answer.dontKnow, true);
		assert.equal(idk.answer.correct, false);
	}

	const clarification = resolveSpokenInput([quizCall], "Wait, is 食べる ichidan or godan?");
	assert.equal(clarification.kind, "quiz-unmatched");
	if (clarification.kind === "quiz-unmatched") {
		assert(!clarification.promptHint.includes("Ichidan rule"));
	}

	const explainCall = assistantMessage([
		{
			type: "toolCall",
			id: "call_explain_1",
			name: "explain",
			arguments: {
				type: "check",
				nodeId: "te-form",
				question: "Explain how to form the て-form of 飲む.",
				correctAnswer: "Change む to んで: 飲んで.",
			},
		},
	], "toolUse");
	const explainAns = resolveSpokenInput([explainCall], "む becomes んで so it is 飲んで");
	assert.equal(explainAns.kind, "answer");
	if (explainAns.kind === "answer") {
		assert.equal(explainAns.answer.kind, "explain");
		assert.equal(explainAns.answer.text, "む becomes んで so it is 飲んで");
		assert.equal(explainAns.answer.committed, "Change む to んで: 飲んで.");
	}
});

test("GPT Live 1.2 uses the selected API voice, delegates the right speech once and ends on the public protocol", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const socket = new FakeSocket();
	const requested: unknown[] = [];
	const refuse = () => { throw new Error("must not use Codex"); };
	let key: string | undefined;
	const manager = createLiveSessionManager({
		getEndpoint: () => undefined, getOpenAI: () => ({ apiKey: key }),
		isCodexConnected: refuse, watchCodexAbort: refuse, refreshCodex: refuse, leaseCodexAuth: refuse,
		getChat: () => ({ id: "app-id", messages: [] }),
		getLiveContext: input => gatherLiveContext({
			list: () => [{ id: "japanese", enabled: true, status: "active" }],
			call: async (_id, _op, request) => ({
				text: "Japanese note",
				profile: (request as { profile?: true }).profile ? `${"漢".repeat(800)} review past tense` : undefined,
			}),
		}, input),
		getRunningTurn: () => undefined, steerChat: refuse, isRunning: () => false,
		runChatInput: async (_id, input, options) => {
			requested.push({ input, options });
			return new Response(null);
		},
		createTransport: options => new LiveTransport({
			...options,
			fetch: async (url, init) => {
				assert.equal(url, "https://api.openai.com/v1/live/sessions");
				assert.equal(init?.redirect, "error");
				assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-key");
				const { session, transport } = JSON.parse(String(init?.body));
				assert.match(session.instructions, /Japanese note/);
				assert.match(session.instructions, /漢{800} review past tense/);
				assert.equal(session.model, "gpt-live-1.2");
				assert.equal(session.store, false);
				assert.equal(session.audio.output.voice, "shida");
				assert.deepEqual(session.client.data_channel.allowed_client_events, []);
				assert.equal(transport.type, "webrtc");
				return Response.json({ session: { id: "live_test" }, transport: { type: "webrtc", sdp: "v=0\r\ns=answer" } });
			},
			createWebSocket: (url, headers) => {
				assert.equal(url, "wss://api.openai.com/v1/live/sessions/live_test/attach");
				assert.deepEqual(headers, { Authorization: "Bearer test-key" });
				queueMicrotask(() => socket.open());
				return socket;
			},
		}),
	});
	const params = { chatId: "app-id", mode: "openai", sdpOffer: "v=0\r\nm=audio 9 RTP/AVP 0", voice: "shida" };
	assert.equal((await manager.availability()).available, false);
	await assert.rejects(manager.start(params), { code: "not_connected" });
	key = "test-key";
	const status = await manager.availability();
	assert.equal(status.mode, "openai");
	assert(!JSON.stringify(status).includes(key));
	await assert.rejects(manager.start({ ...params, mode: "codex" }), { code: "voice_changed" });
	await assert.rejects(manager.start({ ...params, sdpOffer: params.sdpOffer + "\r\nm=video 9" }), /audio-only/);
	const { liveId } = await manager.start(params);
	const fragment = (delta: string, start: number, speaker = "input") => socket.receive({
		type: `session.${speaker}_transcript.delta`, delta, start_ms: start, end_ms: start + 100,
	});
	const request = (id: string, offset: number) => socket.receive({ type: "session.delegation.created", delegation: { target: "client", id }, offset_ms: offset });
	fragment("はい", 100);
	fragment("はい", 200);
	fragment("しつもん", 300, "output");
	request("del_1", 600);
	fragment(" もう一度", 400);
	request("del_1", 600);
	fragment("次", 900);
	t.mock.timers.tick(700);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(requested, [{ input: { type: "text", text: "はいはい もう一度" }, options: { live: true } }]);
	assert(socket.sent.some(s => JSON.parse(s).type === "session.commentary.append" && JSON.parse(s).delegation_id === "del_1"));
	request("del_2", 1200);
	t.mock.timers.tick(700);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(requested.at(-1), { input: { type: "text", text: "次" }, options: { live: true } });
	request("del_empty", 1600);
	t.mock.timers.tick(700);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(requested.length, 2);
	assert.match(socket.sent.at(-1)!, /repeat the last phrase/);
	assert(await manager.setPaused("app-id", liveId, true));
	assert(await manager.setPaused("app-id", liveId, false));
	assert.deepEqual(socket.sent.slice(-2).map(s => JSON.parse(s).type), ["session.input_audio.mute", "session.input_audio.unmute"]);
	assert.equal(manager.getTranscript("app-id")?.find(item => item.role === "assistant")?.text, "しつもん");
	request("del_pending", 2000);
	const stopped = manager.stop("app-id", liveId);
	socket.receive({ type: "session.closed", reason: "close_requested" });
	await stopped;
	t.mock.timers.tick(900);
	assert(socket.closed);
	assert.equal(requested.length, 2);
});

test("API rejects failed signaling without reflecting body, following redirects or retrying a paid creation", async () => {
	let requests = 0;
	const call = new LiveTransport({
		sdpOffer: "v=0\r\nm=audio 9", sessionId: "local", instructions: "test", openAIKey: "fixture", voice: "harema",
		fetch: async () => { requests++; return new Response("private provider payload", { status: 403 }); },
		onEvent: () => {},
	});
	await assert.rejects(call.connect(), e => e instanceof Error && /403/.test(e.message) && !/private provider payload/.test(e.message));
	assert.equal(requests, 1);
});

test("LiveTransport signals Codex with quicksilver headers, connects sideband WS, and closes cleanly", async () => {
	let fetchUrl = "";
	let fetchHeaders = new Headers();
	let fetchBody: Record<string, unknown> = {};
	let wsUrl = "";
	let wsHeaders: Record<string, string> = {};
	const fakeSocket = new FakeSocket();
	const received: LiveWireEvent[] = [];

	const transport = new LiveTransport({
		sessionId: "chat_jp_1",
		sdpOffer: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n",
		instructions: "Teach Japanese naturally.",
		voice: "sol",
		getCodexAuth: async () => ({ accessToken: FAKE_JWT, accountId: "acct_live_123" }),
		fetch: async (input, init) => {
			fetchUrl = String(input);
			fetchHeaders = new Headers(init?.headers);
			fetchBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response("v=0\r\ns=answer\r\n", {
				status: 201,
				headers: { location: "https://chatgpt.com/backend-api/codex/realtime/calls/rtc_jp999" },
			});
		},
		createWebSocket: (url, headers) => {
			wsUrl = url;
			wsHeaders = headers;
			queueMicrotask(() => fakeSocket.open());
			return fakeSocket;
		},
		onEvent: (event) => received.push(event),
	});

	await transport.connect();
	assert.equal(fetchUrl, CODEX_LIVE_SIGNALING_URL);
	assert.equal(fetchHeaders.get("authorization"), `Bearer ${FAKE_JWT}`);
	assert.equal(fetchHeaders.get("openai-alpha"), "quicksilver=v2");
	assert.equal(fetchHeaders.get("originator"), "Codex Desktop");
	assert.equal(fetchHeaders.get("chatgpt-account-id"), "acct_live_123");
	assert(fetchHeaders.get("x-oai-attestation")?.includes('"v":1'));
	assert.equal((fetchBody.session as { model: string }).model, "gpt-live-1-codex");
	assert.equal(transport.sdpAnswer, "v=0\r\ns=answer\r\n");
	assert.equal(wsUrl, "wss://api.openai.com/v1/live/rtc_jp999");
	assert.equal(wsHeaders["OpenAI-Alpha"], "quicksilver=v2");

	fakeSocket.receive({ type: "session.started", session: { id: "sess_1" } });
	assert.deepEqual(received[0], { type: "session.started", session: { id: "sess_1" } });

	await transport.close();
	assert(fakeSocket.sent.some((line) => line.includes('"session.close"')));
	assert(fakeSocket.closed);
});

test("resolveLiveEndpointConfig validates custom endpoint and LiveTransport uses application/sdp + session.update", async () => {
	assert.equal(resolveLiveEndpointConfig({}), undefined);
	assert.throws(() => resolveLiveEndpointConfig({ LH_LIVE_ENDPOINT: "ftp://bad.example" }));
	const endpoint = resolveLiveEndpointConfig({ LH_LIVE_ENDPOINT: "https://voice.example/v1", LH_LIVE_API_KEY: "secret_k" })!;
	assert.equal(endpoint.baseUrl, "https://voice.example/v1");

	let contentType = "";
	let wsUrl = "";
	const fakeSocket = new FakeSocket();
	const transport = new LiveTransport({
		sessionId: "chat_2",
		sdpOffer: "v=0\r\n",
		instructions: "Tutor instructions",
		voice: "breeze",
		endpoint,
		fetch: async (_input, init) => {
			contentType = new Headers(init?.headers).get("content-type") ?? "";
			return new Response("v=0\r\ns=custom\r\n", { status: 201, headers: { location: "/v1/realtime/calls/call_custom_1" } });
		},
		createWebSocket: (url) => {
			wsUrl = url;
			queueMicrotask(() => fakeSocket.open());
			return fakeSocket;
		},
		onEvent: () => {},
	});
	await transport.connect();
	assert.equal(contentType, "application/sdp");
	assert.equal(wsUrl, "wss://voice.example/v1/realtime?call_id=call_custom_1");
	assert(fakeSocket.sent.some((line) => line.includes('"session.update"') && line.includes('"breeze"')));
	await transport.close();
});

test("createLiveSessionManager bridges delegation.created into tutor turns and streams commentary + final reply back", async () => {
	let codexConnected = false;
	const chatMessages: LhMessage[] = [];
	const sentFrames: object[] = [];
	const twoFramesSent = Promise.withResolvers<void>();
	let emitWire!: (event: LiveWireEvent) => void;
	const abortController = new AbortController();

	const manager = createLiveSessionManager({
		getChat: (id) => id === "chat_jp" ? { id, title: "Japanese て-form", kind: "teach", messages: [...chatMessages] } : null,
		runChatInput: async (_chatId, input) => {
			assert.equal(input.type, "text");
			const commentaryMsg = assistantMessage([{ type: "text", text: "Looking at your Japanese notes…" }], "toolUse");
			const finalReply = assistantMessage([{ type: "toolCall", id: "c1", name: "send_to_user", arguments: { message: "「食べて」は正しいです！よくできました。" } }], "stop");
			chatMessages.push(finalReply);
			const encoder = new TextEncoder();
			return new Response(new ReadableStream({
				start(controller) {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "message_end", message: commentaryMsg })}\n\n`));
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
				},
			}), { status: 200, headers: { "content-type": "text/event-stream" } });
		},
		steerChat: async () => "settled",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => codexConnected,
		leaseCodexAuth: async () => ({ accessToken: FAKE_JWT, accountId: "acct_live_123" }),
		watchCodexAbort: () => ({ controller: abortController, release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\ns=ok\r\n",
				connect: async () => {},
				send: async (payload) => {
					sentFrames.push(payload);
					if (sentFrames.length === 2) twoFramesSent.resolve();
				},
				close: async () => {},
			};
		},
		detachGraceMs: 50,
	});

	assert.equal((await manager.availability()).available, false);
	await assert.rejects(
		manager.start({ chatId: "chat_jp", sdpOffer: "v=0\r\n" }),
		(err: unknown) => err instanceof LiveSessionError && err.status === 503 && err.code === "not_connected",
	);

	codexConnected = true;
	assert.equal((await manager.availability()).available, true);

	const started = await manager.start({ chatId: "chat_jp", sdpOffer: "v=0\r\n", voice: "juniper" });
	assert.equal(started.sdpAnswer, "v=0\r\ns=ok\r\n");
	assert.equal(started.voice, "juniper");

	const sseStream = manager.subscribe("chat_jp", started.liveId);
	assert(sseStream);
	const reader = sseStream.getReader();
	const decoder = new TextDecoder();

	emitWire({
		type: "delegation.created",
		item: { type: "delegation", target: "client", id: "del_jp_1", content: [{ type: "input_text", text: "食べるのて形は食べてですか？" }] },
	});

	await twoFramesSent.promise;

	assert.equal(sentFrames.length, 2);
	assert.deepEqual(sentFrames[0], {
		type: "delegation.context.append",
		delegation_item_id: "del_jp_1",
		channel: "commentary",
		content: [{ type: "input_text", text: "Looking at your Japanese notes…" }],
	});
	assert.deepEqual(sentFrames[1], {
		type: "delegation.context.append",
		delegation_item_id: "del_jp_1",
		content: [{ type: "input_text", text: '"Agent Final Message":\n\n「食べて」は正しいです！よくできました。' }],
	});

	abortController.abort();
	let sseText = "";
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		sseText += decoder.decode(value, { stream: true });
	}
	assert(sseText.includes('"type":"ended"'));
	assert.equal(manager.activeLiveId("chat_jp"), undefined);
});

test("a delegated turn that the chat POST only acknowledges is followed to its end before the reply is read out", async () => {
	// Production: the POST answers { ok: true } at once and the turn runs on in the background.
	const chatMessages: LhMessage[] = [];
	const sentFrames: object[] = [];
	const finalSent = Promise.withResolvers<void>();
	let emitWire!: (event: LiveWireEvent) => void;
	let running: { subscribe(): ReadableStream<Uint8Array> } | undefined;
	let subscriptions = 0;
	const encoder = new TextEncoder();

	const manager = createLiveSessionManager({
		getChat: (id) => id === "chat_jp" ? { id, title: "Japanese", kind: "teach", messages: [...chatMessages] } : null,
		runChatInput: async () => {
			const commentary = assistantMessage([{ type: "toolCall", id: "c1", name: "send_to_user", arguments: { message: "はい、食べます。 Now say it in the past." } }], "toolUse");
			const closing = assistantMessage([{ type: "text", text: "Say it aloud when you are ready." }], "stop");
			const handle = {
				subscribe: () => {
					subscriptions += 1;
					return new ReadableStream<Uint8Array>({
						start(controller) {
							setTimeout(() => {
								controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "message_end", message: commentary })}\n\n`));
								controller.close();
								// The messages are saved, and the handle unregistered, only after the stream has ended.
								setTimeout(() => { chatMessages.push(commentary, closing); running = undefined; }, 120);
							}, 30);
						},
					});
				},
			};
			running = handle;
			return Response.json({ ok: true });
		},
		steerChat: async () => "settled",
		isRunning: () => false,
		getRunningTurn: () => running,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: FAKE_JWT, accountId: "acct_live_123" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\ns=ok\r\n",
				connect: async () => {},
				send: async (payload) => {
					sentFrames.push(payload);
					if (!("channel" in payload)) finalSent.resolve();
				},
				close: async () => {},
			};
		},
		detachGraceMs: 50,
	});
	await manager.start({ chatId: "chat_jp", sdpOffer: "v=0\r\n" });
	emitWire({ type: "delegation.created", item: { type: "delegation", target: "client", id: "del_1", content: [{ type: "input_text", text: "猫は魚を食べますか" }] } });
	await finalSent.promise;

	assert.equal(subscriptions, 1);
	assert.deepEqual(sentFrames.at(-1), {
		type: "delegation.context.append",
		delegation_item_id: "del_1",
		content: [{ type: "input_text", text: '"Agent Final Message":\n\nはい、食べます。 Now say it in the past.\n\nSay it aloud when you are ready.' }],
	}, "the tutor's whole reply, not a placeholder sent before the turn had finished");
	assert.deepEqual(sentFrames.filter((frame) => "channel" in frame), [{
		type: "delegation.context.append",
		delegation_item_id: "del_1",
		channel: "commentary",
		content: [{ type: "input_text", text: "はい、食べます。 Now say it in the past." }],
	}], "what the tutor said on the way is passed on as commentary");
	await manager.stop("chat_jp");
});

for (const [name, subscribe] of [
	["whose stream stays open and silent", () => new ReadableStream<Uint8Array>({ start() { /* never sends, never closes */ } })],
	["whose stream ends but which never settles", () => new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } })],
] as const) {
	test(`a delegated turn ${name} stops being followed at the limit, and the call says the tutor is still working`, async () => {
		const sentFrames: object[] = [];
		const finalSent = Promise.withResolvers<void>();
		let emitWire!: (event: LiveWireEvent) => void;
		let cancelled = 0;
		const stuck = {
			subscribe: () => {
				const stream = subscribe();
				const getReader = stream.getReader.bind(stream);
				stream.getReader = ((...args: []) => {
					const reader = getReader(...args);
					const cancel = reader.cancel.bind(reader);
					reader.cancel = (reason?: unknown) => { cancelled += 1; return cancel(reason); };
					return reader;
				}) as typeof stream.getReader;
				return stream;
			},
		};
		const manager = createLiveSessionManager({
			getChat: (id) => id === "chat_jp" ? { id, title: "Japanese", kind: "teach", messages: [] } : null,
			runChatInput: async () => Response.json({ ok: true }),
			steerChat: async () => "settled",
			isRunning: () => false,
			getRunningTurn: () => stuck,
			turnFollowMaxMs: 150,
			getEndpoint: () => undefined,
			refreshCodex: async () => {},
			isCodexConnected: () => true,
			leaseCodexAuth: async () => ({ accessToken: FAKE_JWT, accountId: "acct_live_123" }),
			watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
			createTransport: (options) => {
				emitWire = options.onEvent;
				return { sdpAnswer: "v=0\r\ns=ok\r\n", connect: async () => {}, send: async (payload) => { sentFrames.push(payload); finalSent.resolve(); }, close: async () => {} };
			},
			detachGraceMs: 50,
		});
		await manager.start({ chatId: "chat_jp", sdpOffer: "v=0\r\n" });
		const started = Date.now();
		emitWire({ type: "delegation.created", item: { type: "delegation", target: "client", id: "del_1", content: [{ type: "input_text", text: "こんにちは" }] } });
		// Without a bound on the reader itself the silent stream never lets go: fail fast instead of hanging the suite.
		let giveUp!: NodeJS.Timeout;
		const answered = await Promise.race([finalSent.promise.then(() => true), new Promise<boolean>((resolve) => { giveUp = setTimeout(() => resolve(false), 3000); })]);
		clearTimeout(giveUp);
		assert.equal(answered, true, "the call answered instead of waiting for ever");
		assert.ok(Date.now() - started < 1500, "at about the limit, not later");
		assert.deepEqual(sentFrames.at(-1), { type: "delegation.context.append", delegation_item_id: "del_1", content: [{ type: "input_text", text: '"Agent Final Message":\n\nThe tutor is still working on this. Its answer will appear on screen.' }] });
		if (name.includes("silent")) assert.equal(cancelled, 1, "the open stream was let go of");
		await manager.stop("chat_jp");
	});
}

for (const [name, turn, expected] of [
	["stalls", "stalled", "The tutor is still working on this. Its answer will appear on screen."],
	["ends without writing anything", "empty", "Done."],
	["ends with the tutor's reply", "reply", "はい、そうです。"],
] as const) {
	test(`a spoken turn steered into a running turn that ${name} is still answered`, async () => {
		// The learner speaks while the tutor is busy: the words are steered into the running turn.
		const chatMessages: LhMessage[] = [];
		const sentFrames: object[] = [];
		const finalSent = Promise.withResolvers<void>();
		let emitWire!: (event: LiveWireEvent) => void;
		let running: { subscribe(): ReadableStream<Uint8Array> } | undefined = {
			subscribe: () => new ReadableStream<Uint8Array>({
				start(controller) {
					if (turn === "stalled") return; // open and silent, and never unregistered
					setTimeout(() => {
						controller.close();
						if (turn === "reply") chatMessages.push(assistantMessage([{ type: "toolCall", id: "c1", name: "send_to_user", arguments: { message: "はい、そうです。" } }], "stop"));
						running = undefined;
					}, 30);
				},
			}),
		};
		const steered: string[] = [];
		const manager = createLiveSessionManager({
			getChat: (id) => id === "chat_jp" ? { id, title: "Japanese", kind: "teach", messages: [...chatMessages] } : null,
			runChatInput: async () => { throw new Error("a steered turn starts no turn of its own"); },
			steerChat: async (_chatId, text) => { steered.push(text); return "accepted"; },
			isRunning: () => true,
			getRunningTurn: () => running,
			turnFollowMaxMs: 150,
			getEndpoint: () => undefined,
			refreshCodex: async () => {},
			isCodexConnected: () => true,
			leaseCodexAuth: async () => ({ accessToken: FAKE_JWT, accountId: "acct_live_123" }),
			watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
			createTransport: (options) => {
				emitWire = options.onEvent;
				return { sdpAnswer: "v=0\r\ns=ok\r\n", connect: async () => {}, send: async (payload) => { sentFrames.push(payload); finalSent.resolve(); }, close: async () => {} };
			},
			detachGraceMs: 50,
		});
		await manager.start({ chatId: "chat_jp", sdpOffer: "v=0\r\n" });
		emitWire({ type: "delegation.created", item: { type: "delegation", target: "client", id: "del_1", content: [{ type: "input_text", text: "これでいいですか" }] } });
		let giveUp!: NodeJS.Timeout;
		const answered = await Promise.race([finalSent.promise.then(() => true), new Promise<boolean>((resolve) => { giveUp = setTimeout(() => resolve(false), 3000); })]);
		clearTimeout(giveUp);
		assert.equal(answered, true, "the call was answered instead of being left waiting");
		assert.deepEqual(steered, ["これでいいですか"]);
		assert.deepEqual(sentFrames, [{ type: "delegation.context.append", delegation_item_id: "del_1", content: [{ type: "input_text", text: `"Agent Final Message":\n\n${expected}` }] }]);
		await manager.stop("chat_jp");
	});
}

test("extractLiveSessionContext captures plan progress, recent turns, and active prompt without leaking answers", () => {
	const tree: PlanTree = {
		version: 1,
		nodes: [
			{ id: "particles", title: "Particles は vs が", summary: "Topic marker versus grammatical subject." },
			{ id: "te-form", title: "Te-form conjugation", summary: "Linking actions and making polite requests." },
			{ id: "potential", title: "Potential form" },
		],
		edges: [
			{ from: "particles", to: "te-form" },
			{ from: "te-form", to: "potential" },
		],
	};

	const messages: LhMessage[] = [
		{ id: "u1", role: "user", content: "Let's practice Japanese particles and te-form.", timestamp: 1 },
		assistantMessage([
			{ type: "toolCall", id: "send_1", name: "send_to_user", arguments: { message: "Let's start with は vs が." } },
			{
				type: "toolCall",
				id: "quiz_1",
				name: "quiz",
				arguments: {
					nodeId: "particles",
					question: "Which marks the topic?",
					options: [{ label: "は", value: "wa" }, { label: "が", value: "ga" }],
					correctAnswer: "wa",
					explanation: "は marks the topic.",
				},
			},
		], "toolUse"),
		newAnswerResult("quiz_1", "quiz", {
			kind: "quiz",
			questionText: "Which marks the topic?",
			dontKnow: false,
			answers: [{ index: 0, label: "は", value: "wa" }],
			correct: true,
			answeredAt: "2026-11-26T00:00:00.000Z",
		}),
		assistantMessage([
			{ type: "toolCall", id: "send_2", name: "send_to_user", arguments: { message: "Nice! Now let's move to te-form." } },
		], "toolUse"),
		assistantMessage([
			{
				type: "toolCall",
				id: "quiz_2",
				name: "quiz",
				arguments: {
					nodeId: "te-form",
					question: "What is the te-form of 食べる?",
					options: [{ label: "食べて", value: "tabete" }, { label: "食べって", value: "tabette" }],
					correctAnswer: "tabete",
					explanation: "SECRET_EXPLANATION_DO_NOT_LEAK",
				},
			},
		], "toolUse"),
	];

	const snapshot = extractLiveSessionContext({ tree, messages });
	assert.equal(snapshot.hasPendingQuestion, true);
	assert(snapshot.planSummary?.includes("- [visited] Particles は vs が — Topic marker versus grammatical subject."));
	assert(snapshot.planSummary?.includes("- [current] Te-form conjugation — Linking actions and making polite requests."));
	assert(snapshot.planSummary?.includes("- [upcoming] Potential form"));
	assert(snapshot.planSummary?.includes("Particles は vs が -> Te-form conjugation"));
	assert(snapshot.planSummary?.includes("Te-form conjugation -> Potential form"));
	assert(snapshot.recentTurns?.includes("Learner: Let's practice Japanese particles and te-form."));
	assert(snapshot.recentTurns?.includes("Tutor: Let's start with は vs が."));
	assert(snapshot.recentTurns?.includes("Learner: [answered question] は (correct)"));
	assert(snapshot.recentTurns?.includes("Tutor: Nice! Now let's move to te-form."));
	assert(snapshot.activePrompt?.includes("Question: What is the te-form of 食べる?"));
	assert(snapshot.activePrompt?.includes("食べて"));
	assert(!snapshot.activePrompt?.includes("SECRET_EXPLANATION_DO_NOT_LEAK"));
	assert(!snapshot.recentTurns?.includes("SECRET_EXPLANATION_DO_NOT_LEAK"));

	const instructions = buildTutorLiveInstructions({
		sessionTitle: "Japanese N4",
		sessionKind: "teach",
		...snapshot,
	});
	assert(instructions.includes("Lesson plan overview:"));
	assert(instructions.includes("Currently open on screen:"));
	assert(instructions.includes("Recent conversation"));
	assert(!instructions.includes("SECRET_EXPLANATION_DO_NOT_LEAK"));
});

test("extractLiveSessionContext falls back to plan-block markers and includes practice thinking without modelSolution", () => {
	const messages: LhMessage[] = [
		newPlanBlockMessage("plan_1", {
			kind: "full",
			at: "2026-11-26T00:00:00.000Z",
			current: "n1",
			nodes: [
				{ id: "n1", title: "Kanji readings", status: "current" },
				{ id: "n2", title: "Compounds", status: "upcoming" },
			],
			edges: [{ from: "n1", to: "n2" }],
		}),
		assistantMessage([
			{
				type: "toolCall",
				id: "prob_1",
				name: "problem",
				arguments: {
					statement: "Translate: I want to eat ramen.",
					modelSolution: "SECRET_MODEL_SOLUTION",
				},
			},
		], "toolUse"),
		{
			id: "tr_prob_1",
			role: "toolResult",
			toolCallId: "prob_1",
			toolName: "problem",
			content: [{ type: "text", text: "ok" }],
			details: null,
			isError: false,
			timestamp: 2,
		},
		newThinkingMessage("prob_1", "ラーメンを食べたいです？"),
	];

	const snapshot = extractLiveSessionContext({ messages });
	assert(snapshot.planSummary?.includes("- [current] Kanji readings"));
	assert(snapshot.planSummary?.includes("- [upcoming] Compounds"));
	assert(snapshot.planSummary?.includes("Kanji readings -> Compounds"));
	assert(snapshot.recentTurns?.includes("Tutor: Practice problem: Translate: I want to eat ramen."));
	assert(snapshot.recentTurns?.includes("Learner: [thinking] ラーメンを食べたいです？"));
	assert(snapshot.activePrompt?.includes("Active practice problem: Translate: I want to eat ramen."));
	assert(!snapshot.activePrompt?.includes("SECRET_MODEL_SOLUTION"));
	assert(!snapshot.recentTurns?.includes("SECRET_MODEL_SOLUTION"));
	const turnSummary = extractTurnSpokenSummary(messages);
	assert(turnSummary.includes("Practice problem: Translate: I want to eat ramen."));
	assert(!turnSummary.includes("SECRET_MODEL_SOLUTION"));
});

test("resolveSpokenInput submits multi-select quiz picks spoken together", () => {
	const callId = "call_multi_1";
	const rawOptions = [
		{ label: "は", value: "wa" },
		{ label: "が", value: "ga" },
		{ label: "を", value: "wo" },
	];
	const messages: LhMessage[] = [
		assistantMessage([
			{
				type: "toolCall",
				id: callId,
				name: "quiz",
				arguments: {
					type: "check",
					nodeId: "particles",
					question: "Which are subject or topic markers?",
					multiSelect: true,
					options: rawOptions,
					correctAnswer: ["wa", "ga"],
					explanation: "は marks the topic and が marks the subject.",
				},
			},
		], "toolUse"),
	];
	const displayed = questionDisplayOptions(rawOptions, "quiz", true, callId);
	const waIdx = displayed.options.findIndex((opt) => opt.value === "wa");
	const gaIdx = displayed.options.findIndex((opt) => opt.value === "ga");
	const res = resolveSpokenInput(messages, `${waIdx + 1} and ${gaIdx + 1}`);
	assert.equal(res.kind, "answer");
	assert.equal(res.answer.correct, true);
	assert.deepEqual(res.answer.answers.map((a) => a.value).sort(), ["ga", "wa"]);

	const jpRes = resolveSpokenInput(messages, "は、が");
	assert.equal(jpRes.kind, "answer");
	assert.equal(jpRes.answer.correct, true);

	const unmatched = resolveSpokenInput(messages, "は and something else");
	assert.equal(unmatched.kind, "quiz-unmatched");
});

test("createLiveSessionManager seeds Live transport instructions with plan and recent conversation", async () => {
	let capturedInstructions = "";
	const manager = createLiveSessionManager({
		getChat: () => ({
			id: "chat_ctx",
			title: "Japanese Grammar",
			kind: "teach",
			tree: {
				version: 1,
				nodes: [{ id: "n1", title: "Te-form basics" }],
				edges: [],
			},
			messages: [
				{ id: "u1", role: "user", content: "Explain て-form please", timestamp: 1 },
				assistantMessage([{ type: "text", text: "For ichidan verbs, drop る and add て." }]),
			],
		}),
		runChatInput: async () => new Response("", { status: 200 }),
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			capturedInstructions = options.instructions;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {},
				send: async () => {},
				close: async () => {},
			};
		},
	});

	await manager.start({ chatId: "chat_ctx", sdpOffer: "v=0\r\n" });
	assert(capturedInstructions.includes("Lesson plan overview:"));
	assert(capturedInstructions.includes("Te-form basics"));
	assert(capturedInstructions.includes("Learner: Explain て-form please"));
	assert(capturedInstructions.includes("Tutor: For ichidan verbs, drop る and add て."));
	await manager.stop("chat_ctx");
});

test("sideChatLessonDocument includes lesson plan progress and dependencies when tree is provided without spoiling open quiz", () => {
	const tree: PlanTree = {
		version: 1,
		nodes: [
			{ id: "roles", title: "Particles and grammatical roles" },
			{ id: "verbs", title: "Verb basics and inflection", summary: "Polite, negative, and past endings." },
		],
		edges: [{ from: "roles", to: "verbs" }],
	};
	const messages: LhMessage[] = [
		assistantMessage([
			{ type: "toolCall", id: "send_1", name: "send_to_user", arguments: { message: "Let's check verb endings." } },
			{
				type: "toolCall",
				id: "quiz_open",
				name: "quiz",
				arguments: {
					type: "check",
					nodeId: "verbs",
					question: "Match the verb forms.",
					options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
					correctAnswer: "a",
					explanation: "SECRET_QUIZ_EXPLANATION",
				},
			},
		], "toolUse"),
	];
	const doc = sideChatLessonDocument(messages, tree);
	assert(doc.includes("### Lesson plan"));
	assert(doc.includes("- [upcoming] Particles and grammatical roles"));
	assert(doc.includes("- [current] Verb basics and inflection — Polite, negative, and past endings."));
	assert(doc.includes("Particles and grammatical roles -> Verb basics and inflection"));
	assert(!doc.includes("SECRET_QUIZ_EXPLANATION"));
});

test("createLiveSessionManager routes non-answer spoken questions during an open quiz to sideChats without disturbing the quiz", async () => {
	let emitWire: (event: LiveWireEvent) => void = () => {};
	const sentFrames: object[] = [];
	const frameSent = Promise.withResolvers<void>();
	const sideCalls: { chatId: string; text: string; anchorId: string }[] = [];
	let mainTurnCalled = false;

	const messages: LhMessage[] = [
		{
			...assistantMessage([
				{ type: "toolCall", id: "send_v", name: "send_to_user", arguments: { message: "Here is a verb quiz." } },
				{
					type: "toolCall",
					id: "quiz_v",
					name: "quiz",
					arguments: {
						type: "check",
						nodeId: "verbs",
						question: "Match each line to its reading.",
						options: [{ label: "doesn't watch / didn't watch", value: "a" }, { label: "didn't watch / doesn't watch", value: "b" }],
						correctAnswer: "a",
						explanation: "SECRET_ANSWER",
					},
				},
			], "toolUse"),
			id: "msg_seg_1",
		},
	];

	const manager = createLiveSessionManager({
		getChat: () => ({
			id: "chat_quiz_side",
			title: "日本語",
			tree: { version: 1, nodes: [{ id: "verbs", title: "Verb basics" }], edges: [] },
			messages,
		}),
		runChatInput: async () => {
			mainTurnCalled = true;
			return new Response("", { status: 200 });
		},
		askSideQuestion: async (chatId, text, anchorId) => {
			sideCalls.push({ chatId, text, anchorId });
			const ndjson = [
				JSON.stringify({ type: "text", text: "We have 15 topics in the plan; you're currently on Verb basics." }),
				JSON.stringify({
					type: "done",
					thread: {
						messages: [{ role: "assistant", text: "We have 15 topics in the plan; you're currently on Verb basics." }],
					},
				}),
			].join("\n") + "\n";
			return new Response(ndjson, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
		},
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {},
				send: async (payload) => {
					sentFrames.push(payload);
					frameSent.resolve();
				},
				close: async () => {},
			};
		},
	});

	await manager.start({ chatId: "chat_quiz_side", sdpOffer: "v=0\r\n" });
	emitWire({
		type: "delegation.created",
		item: { type: "delegation", target: "client", id: "del_side_1", content: [{ type: "input_text", text: "What's in our overall lesson plan?" }] },
	});
	await frameSent.promise;

	assert.equal(mainTurnCalled, false);
	assert.deepEqual(sideCalls, [{ chatId: "chat_quiz_side", text: "What's in our overall lesson plan?", anchorId: "msg_seg_1" }]);
	assert.deepEqual(sentFrames[0], {
		type: "delegation.context.append",
		delegation_item_id: "del_side_1",
		content: [{ type: "input_text", text: '"Agent Final Message":\n\nWe have 15 topics in the plan; you\'re currently on Verb basics.' }],
	});
	await manager.stop("chat_quiz_side");
});

test("createLiveSessionManager sends plan and recent turns via commentary and fits quiz fallback final reply in one chunk", async () => {
	let emitWire: (event: LiveWireEvent) => void = () => {};
	const sentFrames: { channel?: string; content?: { text?: string }[] }[] = [];
	const finalSent = Promise.withResolvers<void>();

	const manager = createLiveSessionManager({
		getChat: () => ({
			id: "chat_quiz_fb",
			title: "日本語",
			tree: { version: 1, nodes: [{ id: "verbs", title: "Verb basics" }], edges: [] },
			messages: [
				{ id: "u1", role: "user", content: "Let's study verb negation.", timestamp: 1 },
				assistantMessage([
					{ type: "toolCall", id: "send_v", name: "send_to_user", arguments: { message: "ない marks negation." } },
					{
						type: "toolCall",
						id: "quiz_v",
						name: "quiz",
						arguments: {
							type: "check",
							nodeId: "verbs",
							question: "Match the readings.",
							options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
							correctAnswer: "a",
							explanation: "SECRET",
						},
					},
				], "toolUse"),
			],
		}),
		runChatInput: async () => new Response("", { status: 200 }),
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {},
				send: async (payload) => {
					const frame = payload as { channel?: string; content?: { text?: string }[] };
					sentFrames.push(frame);
					if (frame.channel === undefined) finalSent.resolve();
				},
				close: async () => {},
			};
		},
	});

	await manager.start({ chatId: "chat_quiz_fb", sdpOffer: "v=0\r\n" });
	emitWire({
		type: "delegation.created",
		item: { type: "delegation", target: "client", id: "del_fb_1", content: [{ type: "input_text", text: "What's in our plan?" }] },
	});
	await finalSent.promise;
	const commentaryText = sentFrames.filter((f) => f.channel === "commentary").map((f) => f.content?.[0]?.text ?? "").join("");
	const finalFrames = sentFrames.filter((f) => f.channel === undefined);
	assert.equal(finalFrames.length, 1, "fallback Agent Final Message fits in a single 500-byte chunk");
	const finalText = finalFrames[0]?.content?.[0]?.text ?? "";
	assert(Buffer.byteLength(finalText, "utf8") <= 500);
	assert(commentaryText.includes("Lesson plan overview:"));
	assert(commentaryText.includes("Recent conversation:"));
	assert(commentaryText.includes("ない marks negation."));
	assert(finalText.includes("Let's study verb negation."));
	assert(finalText.includes("Verb basics"));
	assert(!commentaryText.includes("SECRET"));
	assert(!finalText.includes("SECRET"));
	await manager.stop("chat_quiz_fb");
});

test("createLiveSessionManager injects custom Live Voice instructions from settings", async () => {
	let capturedInstructions = "";
	const manager = createLiveSessionManager({
		getChat: () => ({ id: "chat_custom_prompt", title: "日本語", kind: "teach", messages: [] }),
		runChatInput: async () => new Response("", { status: 200 }),
		getLivePrompt: () => "Mainly used for Japanese learning. Read the plan and mix Japanese and English naturally.",
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			capturedInstructions = options.instructions;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {},
				send: async () => {},
				close: async () => {},
			};
		},
	});

	await manager.start({ chatId: "chat_custom_prompt", sdpOffer: "v=0\r\n" });
	assert(capturedInstructions.includes("Custom Live Voice instructions from the user"));
	assert(capturedInstructions.includes("Mainly used for Japanese learning. Read the plan and mix Japanese and English naturally."));
	await manager.stop("chat_custom_prompt");
});

test("extractLiveSessionContext keeps opening learner goal when history exceeds recent window", () => {
	const messages: LhMessage[] = [
		{ id: "u0", role: "user", content: "Teach me Japanese grammar from scratch for reading manga.", timestamp: 1 },
	];
	for (let i = 1; i <= 15; i++) {
		messages.push(
			assistantMessage([{ type: "text", text: `Lesson step ${i} explanation.` }]),
			{ id: `u${i}`, role: "user", content: `Follow-up question ${i}.`, timestamp: i + 1 },
		);
	}
	const snapshot = extractLiveSessionContext({ messages });
	assert(snapshot.recentTurns?.includes("Session start ("));
	assert(snapshot.recentTurns?.includes("Teach me Japanese grammar from scratch for reading manga."));
	assert(snapshot.recentTurns?.includes("Follow-up question 15."));
});

test("createLiveSessionManager surfaces side-chat provider errors and earlier context in a single-chunk fallback reply", async () => {
	let emitWire: (event: LiveWireEvent) => void = () => {};
	const sentFrames: { channel?: string; content?: { text?: string }[] }[] = [];
	const finalSent = Promise.withResolvers<void>();

	const messages: LhMessage[] = [
		{ id: "u_init", role: "user", content: "trying to learn japanese grammar from the beginning", timestamp: 1 },
		{
			...assistantMessage([
				{ type: "toolCall", id: "send_e", name: "send_to_user", arguments: { message: "Check verb past negative." } },
				{
					type: "toolCall",
					id: "quiz_e",
					name: "quiz",
					arguments: {
						type: "check",
						nodeId: "verbs",
						question: "Pick the reading.",
						options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
						correctAnswer: "a",
						explanation: "SECRET_EXPLANATION",
					},
				},
			], "toolUse"),
			id: "msg_err_seg",
		},
	];

	const manager = createLiveSessionManager({
		getChat: () => ({
			id: "chat_side_err",
			title: "日本語",
			tree: {
				version: 1,
				nodes: [
					{ id: "roles", title: "Particles" },
					{ id: "verbs", title: "Verb basics" },
				],
				edges: [{ from: "roles", to: "verbs" }],
			},
			messages,
		}),
		runChatInput: async () => new Response("", { status: 200 }),
		askSideQuestion: async () => {
			const ndjson = JSON.stringify({
				type: "done",
				thread: {
					messages: [{ role: "assistant", text: "", error: "Claude usage limit reached. Check your provider account and try again later." }],
				},
			}) + "\n";
			return new Response(ndjson, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
		},
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {},
				send: async (payload) => {
					const frame = payload as { channel?: string; content?: { text?: string }[] };
					sentFrames.push(frame);
					if (frame.channel === undefined) finalSent.resolve();
				},
				close: async () => {},
			};
		},
	});

	await manager.start({ chatId: "chat_side_err", sdpOffer: "v=0\r\n" });
	emitWire({
		type: "delegation.created",
		item: { type: "delegation", target: "client", id: "del_err_1", content: [{ type: "input_text", text: "How far back can you see?" }] },
	});
	await finalSent.promise;
	const finalFrames = sentFrames.filter((f) => f.channel === undefined);
	assert.equal(finalFrames.length, 1);
	const text = finalFrames[0]?.content?.[0]?.text ?? "";
	assert(Buffer.byteLength(text, "utf8") <= 500);
	assert(text.includes("Claude usage limit reached."));
	assert(text.includes("only ask for a quiz pick if they are answering it."));
	assert(text.includes("trying to learn japanese grammar from the beginning"));
	assert(text.includes("Verb basics"));
	assert(!text.includes("SECRET_EXPLANATION"));
	await manager.stop("chat_side_err");
});

test("upsertLiveTranscript updates active turn in place and caps history length", () => {
	let history: LiveTranscriptEntry[] = [];
	history = upsertLiveTranscript(history, { role: "user", turn: 1, text: "食べ", final: false });
	history = upsertLiveTranscript(history, { role: "user", turn: 1, text: "食べなかった", final: true });
	history = upsertLiveTranscript(history, { role: "assistant", turn: 1, text: "That means didn't eat.", final: true });
	assert.equal(history.length, 2);
	assert.deepEqual(history[0], { role: "user", turn: 1, text: "食べなかった", final: true });
	assert.deepEqual(history[1], { role: "assistant", turn: 1, text: "That means didn't eat.", final: true });

	let capped: LiveTranscriptEntry[] = [];
	for (let i = 1; i <= 5; i++) {
		capped = upsertLiveTranscript(capped, { role: "user", turn: i, text: `Turn ${i}`, final: true }, 3);
	}
	assert.deepEqual(capped.map((entry) => entry.turn), [3, 4, 5]);
});

test("createLiveSessionManager accumulates transcript history and replays all turns on subscribe", async () => {
	let emitWire: (event: LiveWireEvent) => void = () => {};
	const manager = createLiveSessionManager({
		getChat: () => ({ id: "chat_tr_hist", title: "日本語", messages: [] }),
		runChatInput: async () => new Response("", { status: 200 }),
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {},
				send: async () => {},
				close: async () => {},
			};
		},
	});

	const started = await manager.start({ chatId: "chat_tr_hist", sdpOffer: "v=0\r\n" });
	emitWire({ type: "input_transcript.added", item: { text: "すみま" } });
	emitWire({ type: "input_transcript.added", item: { text: "せん" } });
	emitWire({ type: "turn.done", turn: { role: "user", transcript: "すみません" } });
	emitWire({ type: "output_transcript.added", item: { text: "はい、" } });
	emitWire({ type: "turn.done", turn: { role: "assistant", transcript: "はい、どうぞ！" } });

	const stream = manager.subscribe("chat_tr_hist", started.liveId);
	assert(stream);
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let raw = "";
	const events: LiveClientEvent[] = [];
	while (events.length < 3) {
		const { value, done } = await reader.read();
		if (done) break;
		raw += decoder.decode(value, { stream: true });
		let idx = raw.indexOf("\n\n");
		while (idx !== -1) {
			const frame = raw.slice(0, idx);
			raw = raw.slice(idx + 2);
			const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
			if (dataLine) events.push(JSON.parse(dataLine.slice(6)) as LiveClientEvent);
			idx = raw.indexOf("\n\n");
		}
	}
	await reader.cancel();
	const replayed = events.filter((e): e is Extract<LiveClientEvent, { type: "transcript" }> => e.type === "transcript").map((e) => e.entry);
	assert.deepEqual(replayed, [
		{ role: "user", turn: 1, text: "すみません", final: true },
		{ role: "assistant", turn: 1, text: "はい、どうぞ！", final: true },
	]);
	await manager.stop("chat_tr_hist");
});

test("buildTutorLiveSessionSeed stays under 500-token limit with dense Japanese and custom instructions", () => {
	const seed = buildTutorLiveSessionSeed({
		sessionTitle: "日本語",
		sessionKind: "teach",
		compactMemory: 'started with "trying to learn japanese grammar from the beginning"; covered Meaning, Particles; now on Verb basics; 10 topics ahead',
		planTitles: Array.from({ length: 18 }, (_, i) => `${i + 1}. 日本語トピック${i + 1}`).join("; "),
		activePrompt: "Question: 犬は見ない / 犬は見なかった",
		recentTurns: "Learner: 食べなかったって過去否定？\n\nTutor: はい、ないの過去形はなかったです。",
		customInstructions: "We are primarily using Live Voice for learning Japanese. ".repeat(30),
	});
	assert(estimateLiveContextTokens(seed) <= LIVE_SESSION_SEED_MAX_TOKENS);
	assert(seed.includes("日本語"));
	assert(seed.includes("Verb basics"));
	assert(seed.includes("User preferences:"));
});

test("createLiveSessionManager seeds Codex live context once via commentary session.context.append and streams turn.created/turn.delta", async () => {
	let emitWire: (event: LiveWireEvent) => void = () => {};
	const sentFrames: { type?: string; channel?: string; content?: { text?: string }[] }[] = [];

	const manager = createLiveSessionManager({
		getChat: () => ({
			id: "chat_seed",
			title: "日本語",
			kind: "teach",
			tree: { version: 1, nodes: [{ id: "verbs", title: "Verb basics" }], edges: [] },
			messages: [{ id: "u1", role: "user", content: "trying to learn japanese from the beginning", timestamp: 1 }],
		}),
		runChatInput: async () => new Response("", { status: 200 }),
		getLivePrompt: () => "Mix Japanese and English naturally.",
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {
					// Simulate session.started arriving before connect() resolves
					emitWire({ type: "session.started", session: { id: "rtc_test_1" } });
				},
				send: async (payload) => {
					sentFrames.push(payload as { type?: string; channel?: string; content?: { text?: string }[] });
				},
				close: async () => {},
			};
		},
	});

	const started = await manager.start({ chatId: "chat_seed", sdpOffer: "v=0\r\n" });
	// Wait one microtask for seed send
	await Promise.resolve();
	const seedFrames = sentFrames.filter((f) => f.type === "session.context.append");
	assert.equal(seedFrames.length, 1);
	assert.equal(seedFrames[0]?.channel, "commentary");
	const seedText = seedFrames[0]?.content?.[0]?.text ?? "";
	assert(seedText.includes("Verb basics"));
	assert(seedText.includes("Mix Japanese and English naturally."));

	// Verify turn.created + turn.delta wire parsing & streaming into transcript history
	const created = parseLiveWireEvent(JSON.stringify({ type: "turn.created", turn: { id: "t1", role: "assistant", transcript: "Codeword" } }));
	const delta = parseLiveWireEvent(JSON.stringify({ type: "turn.delta", turn_id: "t1", delta: " is Osaka." }));
	assert(created && delta);
	emitWire(created);
	emitWire(delta);

	const stream = manager.subscribe("chat_seed", started.liveId);
	assert(stream);
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let raw = "";
	const events: LiveClientEvent[] = [];
	while (events.length < 2) {
		const { value, done } = await reader.read();
		if (done) break;
		raw += decoder.decode(value, { stream: true });
		let idx = raw.indexOf("\n\n");
		while (idx !== -1) {
			const frame = raw.slice(0, idx);
			raw = raw.slice(idx + 2);
			const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
			if (dataLine) events.push(JSON.parse(dataLine.slice(6)) as LiveClientEvent);
			idx = raw.indexOf("\n\n");
		}
	}
	await reader.cancel();
	const replayed = events.filter((e): e is Extract<LiveClientEvent, { type: "transcript" }> => e.type === "transcript").map((e) => e.entry);
	assert.deepEqual(replayed, [{ role: "assistant", turn: 1, text: "Codeword is Osaka.", final: false }]);
	await manager.stop("chat_seed");
});

test("createLiveSessionManager supports pause/resume wire control and phase updates", async () => {
	let emitWire: (event: LiveWireEvent) => void = () => {};
	const sentFrames: { type?: string }[] = [];

	const manager = createLiveSessionManager({
		getChat: () => ({ id: "chat_pause", title: "日本語", messages: [] }),
		runChatInput: async () => new Response("", { status: 200 }),
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {},
				send: async (payload) => { sentFrames.push(payload as { type?: string }); },
				close: async () => {},
			};
		},
	});

	assert.deepEqual(parseLiveWireEvent('{"type":"input_audio.paused"}'), { type: "input_audio.paused" });
	assert.deepEqual(parseLiveWireEvent('{"type":"input_audio.resumed"}'), { type: "input_audio.resumed" });

	const started = await manager.start({ chatId: "chat_pause", sdpOffer: "v=0\r\n" });
	const stream = manager.subscribe("chat_pause", started.liveId);
	assert(stream);
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let raw = "";
	const readEvents = async (target: number): Promise<LiveClientEvent[]> => {
		const out: LiveClientEvent[] = [];
		while (out.length < target) {
			const { value, done } = await reader.read();
			if (done) break;
			raw += decoder.decode(value, { stream: true });
			let idx = raw.indexOf("\n\n");
			while (idx !== -1) {
				const frame = raw.slice(0, idx);
				raw = raw.slice(idx + 2);
				const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
				if (dataLine) out.push(JSON.parse(dataLine.slice(6)) as LiveClientEvent);
				idx = raw.indexOf("\n\n");
			}
		}
		return out;
	};

	const initial = await readEvents(1);
	assert.deepEqual(initial[0], { type: "phase", phase: "listening" });

	assert.equal(await manager.setPaused("chat_pause", started.liveId, true), true);
	assert.deepEqual(sentFrames.at(-1), { type: "input_audio.pause" });
	const pausedEvt = await readEvents(1);
	assert.deepEqual(pausedEvt[0], { type: "phase", phase: "paused" });

	// Server-initiated resume ack transitions back to listening.
	assert.equal(await manager.setPaused("chat_pause", started.liveId, false), true);
	assert.deepEqual(sentFrames.at(-1), { type: "input_audio.resume" });
	const resumedEvt = await readEvents(1);
	assert.deepEqual(resumedEvt[0], { type: "phase", phase: "listening" });

	// Wire-initiated pause also updates phase.
	emitWire({ type: "input_audio.paused" });
	const wirePaused = await readEvents(1);
	assert.deepEqual(wirePaused[0], { type: "phase", phase: "paused" });
	emitWire({ type: "input_audio.resumed" });
	const wireResumed = await readEvents(1);
	assert.deepEqual(wireResumed[0], { type: "phase", phase: "listening" });

	await reader.cancel();
	await manager.stop("chat_pause");
});

test("createLiveSessionManager persists voice transcript across restarts, appends turns monotonically, and seeds prior voice context", async () => {
	let persistedTranscript: LiveTranscriptEntry[] = [];
	let emitWire: (event: LiveWireEvent) => void = () => {};
	const sentFrames: { type?: string; channel?: string; content?: { text?: string }[] }[] = [];

	const manager = createLiveSessionManager({
		getChat: () => ({
			id: "chat_resume",
			title: "日本語",
			kind: "teach",
			tree: { version: 1, nodes: [{ id: "verbs", title: "Verb basics" }], edges: [] },
			messages: [{ id: "u1", role: "user", content: "Teach me Japanese.", timestamp: 1 }],
			liveTranscript: persistedTranscript,
		}),
		saveLiveTranscript: (_chatId, entries) => {
			persistedTranscript = entries;
		},
		runChatInput: async () => new Response("", { status: 200 }),
		getLivePrompt: () => "Mix Japanese and English naturally.",
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {
					emitWire({ type: "session.started", session: { id: "rtc_resume" } });
				},
				send: async (payload) => {
					sentFrames.push(payload as { type?: string; channel?: string; content?: { text?: string }[] });
				},
				close: async () => {},
			};
		},
	});

	// Session 1: speak one finalized turn and one partial turn, then stop.
	await manager.start({ chatId: "chat_resume", sdpOffer: "v=0\r\n" });
	emitWire({ type: "turn.done", turn: { role: "user", transcript: "Let's practice ordering ramen in Japanese." } });
	emitWire({ type: "turn.created", turn: { id: "a1", role: "assistant", transcript: "Sure! Try saying ラーメンをください." } });
	await manager.stop("chat_resume");

	// Partial assistant turn should be finalized and persisted on stop.
	assert.deepEqual(persistedTranscript, [
		{ role: "user", turn: 1, text: "Let's practice ordering ramen in Japanese.", final: true },
		{ role: "assistant", turn: 1, text: "Sure! Try saying ラーメンをください.", final: true },
	]);
	assert.deepEqual(manager.getTranscript("chat_resume"), persistedTranscript);

	// Session 2: restart in the same chat; seed must include prior voice conversation and new turns must append as turn 2.
	sentFrames.length = 0;
	const restarted = await manager.start({ chatId: "chat_resume", sdpOffer: "v=0\r\n" });
	await Promise.resolve();
	const seedFrames = sentFrames.filter((f) => f.type === "session.context.append");
	assert.equal(seedFrames.length, 1);
	const seedText = seedFrames[0]?.content?.[0]?.text ?? "";
	assert(estimateLiveContextTokens(seedText) <= LIVE_SESSION_SEED_MAX_TOKENS);
	assert(seedText.includes("Prior voice chat (memory only; wait for learner):"));
	assert(seedText.includes("ordering ramen"));
	assert(seedText.includes("ラーメンをください"));

	emitWire({ type: "turn.done", turn: { role: "user", transcript: "What about asking for water too?" } });
	emitWire({ type: "turn.done", turn: { role: "assistant", transcript: "Say お水をください!" } });

	assert.deepEqual(persistedTranscript, [
		{ role: "user", turn: 1, text: "Let's practice ordering ramen in Japanese.", final: true },
		{ role: "assistant", turn: 1, text: "Sure! Try saying ラーメンをください.", final: true },
		{ role: "user", turn: 2, text: "What about asking for water too?", final: true },
		{ role: "assistant", turn: 2, text: "Say お水をください!", final: true },
	]);

	// Subscribe replays all 4 turns (session 1 + session 2) in order.
	const stream = manager.subscribe("chat_resume", restarted.liveId);
	assert(stream);
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let raw = "";
	const events: LiveClientEvent[] = [];
	while (events.length < 5) {
		const { value, done } = await reader.read();
		if (done) break;
		raw += decoder.decode(value, { stream: true });
		let idx = raw.indexOf("\n\n");
		while (idx !== -1) {
			const frame = raw.slice(0, idx);
			raw = raw.slice(idx + 2);
			const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
			if (dataLine) events.push(JSON.parse(dataLine.slice(6)) as LiveClientEvent);
			idx = raw.indexOf("\n\n");
		}
	}
	await reader.cancel();
	const replayed = events.filter((e): e is Extract<LiveClientEvent, { type: "transcript" }> => e.type === "transcript").map((e) => e.entry);
	assert.deepEqual(replayed, persistedTranscript);

	// Clear transcript resets persisted store and live history.
	assert.equal(manager.clearTranscript("chat_resume"), true);
	assert.deepEqual(persistedTranscript, []);
	assert.deepEqual(manager.getTranscript("chat_resume"), []);
	await manager.stop("chat_resume");
});

test("buildTutorLiveSessionSeed prioritizes the most recent prior voice exchanges within the 410-token cap", () => {
	const history: LiveTranscriptEntry[] = [];
	for (let i = 1; i <= 12; i++) {
		history.push(
			{ role: "user", turn: i, text: `Voice topic number ${i} about Japanese grammar step ${i}.`, final: true },
			{ role: "assistant", turn: i, text: `Tutor voice reply ${i} covering example ${i}.`, final: true },
		);
	}
	const priorVoiceTurns = extractPriorVoiceTurns(sanitizeLiveTranscript(history));
	assert(priorVoiceTurns);
	const seed = buildTutorLiveSessionSeed({
		sessionTitle: "日本語",
		sessionKind: "teach",
		compactMemory: 'started with "trying to learn japanese"; now on Verb basics',
		planTitles: Array.from({ length: 15 }, (_, i) => `${i + 1}. Topic ${i + 1}`).join("; "),
		activePrompt: "Question: Pick the right verb form.",
		customInstructions: "Speak warmly and mix Japanese with English explanations.",
		priorVoiceTurns,
	});
	assert(estimateLiveContextTokens(seed) <= LIVE_SESSION_SEED_MAX_TOKENS);
	assert(seed.includes("Prior voice chat (memory only; wait for learner):"));
	assert(seed.includes("Tutor voice reply 12 covering example 12."));
	assert(seed.includes("Voice topic number 12"));
	assert(!seed.includes("Voice topic number 1 "));
});

test("createLiveSessionManager deduplicates leading-space cumulative turn deltas and splits interrupted turns cleanly", async () => {
	let emitWire: (event: LiveWireEvent) => void = () => {};
	let persisted: LiveTranscriptEntry[] = [];

	const manager = createLiveSessionManager({
		getChat: () => ({ id: "chat_dedup", title: "日本語", messages: [], liveTranscript: persisted }),
		saveLiveTranscript: (_chatId, entries) => { persisted = entries; },
		runChatInput: async () => new Response("", { status: 200 }),
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => {},
				send: async () => {},
				close: async () => {},
			};
		},
	});

	await manager.start({ chatId: "chat_dedup", sdpOffer: "v=0\r\n" });
	// Leading-space cumulative delta must replace, not duplicate the prefix.
	emitWire({ type: "turn.created", turn: { id: "a1", role: "assistant", transcript: "了解。好きなスナック" } });
	emitWire({ type: "turn.delta", turnId: "a1", delta: " 了解。好きなスナックは味噌ラーメン" });
	// New turn.created before turn.done finalizes a1 and starts turn 2 instead of concatenating.
	emitWire({ type: "turn.created", turn: { id: "a2", role: "assistant", transcript: "次はどうしようか？" } });
	emitWire({ type: "turn.done", turn: { id: "a2", role: "assistant", transcript: "次はどうしようか？" } });

	assert.deepEqual(persisted, [
		{ role: "assistant", turn: 1, text: "了解。好きなスナックは味噌ラーメン", final: true },
		{ role: "assistant", turn: 2, text: "次はどうしようか？", final: true },
	]);
	await manager.stop("chat_dedup");
});

test("buildTutorLiveSessionSeed preserves realistic long English custom prompt within the 465-token cap", () => {
	const longPrompt = [
		"We are primarily using Live Voice for learning Japanese.",
		"Use the full lesson plan as our guide when I ask where we are or what comes next.",
		"Speak naturally in a mix of English and Japanese: explain grammar in English and use natural Japanese for drills.",
		"Pronounce Japanese words clearly at a learner-friendly pace and never spell out romaji unless asked.",
		"Give brief concrete feedback on spoken Japanese particles, verb forms, and politeness level.",
		"TAIL_PREFERENCE_MARKER: keep replies concise and conversational.",
	].join(" ");
	const seed = buildTutorLiveSessionSeed({
		sessionTitle: "日本語",
		sessionKind: "teach",
		compactMemory: 'started with "trying to learn japanese"; now on Verb basics',
		customInstructions: longPrompt,
		priorVoiceTurns: "Learner: Let's practice ordering ramen.\nTutor: Try saying ラーメンをください.",
	});
	assert(estimateLiveContextTokens(seed) <= LIVE_SESSION_SEED_MAX_TOKENS);
	assert(seed.includes("TAIL_PREFERENCE_MARKER"));
	assert(seed.includes("ラーメンをください"));
});

// FORK: a plugin's note in the Live Voice context, and spoken turns marked as live.
const SUBJECT_NOTE = "Learner is at N5. Due for review: は vs が, particle に. Keep sentences short; one question at a time.";
const notesBase = {
	sessionTitle: "日本語",
	sessionKind: "teach",
	compactMemory: 'started with "trying to learn japanese"; covered Meaning, Particles; now on Verb basics',
	planTitles: Array.from({ length: 18 }, (_, i) => `${i + 1}. 日本語トピック${i + 1}`).join("; "),
	activePrompt: "Question: 犬は見ない / 犬は見なかった",
	recentTurns: "Learner: 食べなかったって過去否定？\n\nTutor: はい、ないの過去形はなかったです。",
	customInstructions: "We are primarily using Live Voice for learning Japanese. ".repeat(30),
};
const notesVoiceHistory = Array.from({ length: 12 }, (_, i): LiveTranscriptEntry[] => [
	{ role: "user", turn: i + 1, text: `Voice topic number ${i + 1} about Japanese grammar step ${i + 1}.`, final: true },
	{ role: "assistant", turn: i + 1, text: `Tutor voice reply ${i + 1} covering example ${i + 1}.`, final: true },
]).flat();
const notesVoiceTurns = extractPriorVoiceTurns(sanitizeLiveTranscript(notesVoiceHistory))!;

/** A manager over one fake chat; `seen` collects the instructions the call opened with and what it was sent. */
function notesManager(deps: Partial<LiveSessionDeps> = {}, chat: ReturnType<LiveSessionDeps["getChat"]> = { id: "chat_notes", title: "日本語", kind: "teach", messages: [] }) {
	const seen = { instructions: "", frames: [] as { type?: string; channel?: string; content?: { text?: string }[] }[] };
	let emitWire: (event: LiveWireEvent) => void = () => {};
	const manager = createLiveSessionManager({
		getChat: () => chat,
		runChatInput: async () => new Response("", { status: 200 }),
		steerChat: async () => "stale",
		isRunning: () => false,
		getRunningTurn: () => undefined,
		getEndpoint: () => undefined,
		refreshCodex: async () => {},
		isCodexConnected: () => true,
		leaseCodexAuth: async () => ({ accessToken: "tok", accountId: "acct" }),
		watchCodexAbort: () => ({ controller: new AbortController(), release: () => {} }),
		createTransport: (options) => {
			seen.instructions = options.instructions;
			emitWire = options.onEvent;
			return {
				sdpAnswer: "v=0\r\n",
				connect: async () => { emitWire({ type: "session.started", session: { id: "rtc_notes" } }); },
				send: async (payload) => { seen.frames.push(payload as (typeof seen.frames)[number]); },
				close: async () => {},
			};
		},
		...deps,
	});
	return { manager, seen, emit: (event: LiveWireEvent) => emitWire(event) };
}
const seedOf = (seen: ReturnType<typeof notesManager>["seen"]) => seen.frames.filter((frame) => frame.type === "session.context.append").map((frame) => frame.content?.[0]?.text ?? "");
async function until(condition: () => boolean) {
	for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
	assert(condition(), "timed out waiting");
}

test("buildTutorLiveSessionSeed gives a plugin's subject notes a budget of their own and still fits the cap, with and without prior voice chat", () => {
	for (const priorVoiceTurns of [undefined, notesVoiceTurns]) {
		const without = buildTutorLiveSessionSeed({ ...notesBase, priorVoiceTurns });
		const seed = buildTutorLiveSessionSeed({ ...notesBase, priorVoiceTurns, subjectNotes: SUBJECT_NOTE });
		assert(estimateLiveContextTokens(seed) <= LIVE_SESSION_SEED_MAX_TOKENS);
		assert(seed.includes(`Subject notes: ${SUBJECT_NOTE}`), "the whole note is in");
		assert(seed.includes("User preferences:"), "the long custom prompt still gets what is left");
		if (priorVoiceTurns) {
			assert(seed.includes("Prior voice chat (memory only; wait for learner):"));
			assert(seed.includes("Tutor voice reply 12 covering example 12."), "the newest voice exchange survives");
		}
		// Nothing to say means the seed is exactly what it was without the extension.
		assert.equal(buildTutorLiveSessionSeed({ ...notesBase, priorVoiceTurns, subjectNotes: " \n " }), without);
	}
});

test("subject notes are cut to their own budget in any language, and the rest of the seed shares what is left", () => {
	for (const long of ["Review the particle は against が in short sentences before moving on. ".repeat(20), "助詞の復習を短い文で行い、次に進む前に確認する。".repeat(20)]) {
		const seed = buildTutorLiveSessionSeed({ ...notesBase, priorVoiceTurns: notesVoiceTurns, subjectNotes: long });
		const part = seed.match(/Subject notes: (.+?) Rules:/)![1]!;
		assert(estimateLiveContextTokens(part) <= LIVE_SUBJECT_NOTES_MAX_TOKENS);
		assert(part.endsWith("…"));
		assert(estimateLiveContextTokens(seed) <= LIVE_SESSION_SEED_MAX_TOKENS);
		assert(seed.includes("Prior voice chat (memory only; wait for learner):"));
		assert(seed.includes("User preferences:"));
	}
});

test("gatherLiveContext asks every active plugin for liveContext with the chat id, cuts each answer to 600 characters and joins them", async () => {
	const calls: { id: string; operation: string; input: unknown }[] = [];
	const answers: Record<string, unknown> = {
		first: { text: "  first note  " },
		second: { text: "y".repeat(900) },
		blank: { text: "   " },
		odd: "just a string",
		none: null,
		off: { text: "never asked" },
	};
	const host = {
		list: () => Object.keys(answers).map((id) => ({ id, enabled: id !== "off", status: "active" as const })),
		call: async (id: string, operation: string, input?: unknown) => { calls.push({ id, operation, input }); return answers[id]; },
	};
	assert.equal(await gatherLiveContext(host, { chatId: "chat_x" }), `first note\n${"y".repeat(600)}`);
	assert.deepEqual(calls.map((call) => call.id), ["first", "second", "blank", "odd", "none"]);
	assert.deepEqual(calls[0], { id: "first", operation: "liveContext", input: { chatId: "chat_x" } });
	assert.equal(await gatherLiveContext({ list: () => [], call: async () => undefined }, { chatId: "chat_x" }), undefined);
});

test("the preview uses only the selected active plugin and the real profile limits", async () => {
	const seen: string[] = [];
	const host = {
		list: () => ["japanese", "notes"].map(id => ({ id, enabled: true, status: "active" as const })),
		call: async (id: string) => { seen.push(id); return { text: "Speak slowly.", profile: '{"word":"水"}' }; },
	};
	const api = await livePluginNote(host, "japanese", { chatId: "lesson", profile: true });
	assert.equal(api?.profile, '{"word":"水"}');
	assert.equal((await livePluginNote(host, "japanese", { chatId: "lesson" }))?.profile, undefined);
	assert.equal(await livePluginNote(host, "other", { chatId: "lesson" }), undefined);
	assert.deepEqual(seen, ["japanese", "japanese"]);
});

test("explicit handoff commands are not general practice, negation or example sentences", () => {
	assert.equal(spokenHandoff("Send this to chat for listening practice."), "listening");
	assert.equal(spokenHandoff("Let's continue in chat."), "continue");
	assert.equal(spokenHandoff("Please send this to the main chat for listening and speaking practice."), "mixed");
	assert.equal(spokenHandoff("チャットでスピーキングの練習をしてください。"), "speaking");
	for (const text of ["No, don't send this to chat", "How do I say send this to chat?", "Can we practice listening?", "チャットに送らないで"]) assert.equal(spokenHandoff(text), undefined);
	const entries = Array.from({ length: 13 }, (_, n) => ({ role: "user" as const, turn: n + 1, final: n !== 11, text: `utterance-${n + 1}.` }));
	const text = handoffContext({ id: "bookmark", focus: "speaking", user: 12, assistant: 0 }, entries);
	assert.match(text, /utterance-4\./);
	assert.match(text, /utterance-11\./);
	assert.doesNotMatch(text, /utterance-(?:3|12|13)\./);
});

test("an unanswered question suppresses API study hints without losing speech guidance", async () => {
	const question = assistantMessage([{
		type: "toolCall", id: "q", name: "explain",
		arguments: { type: "check", nodeId: "verbs", question: "How do you form the past?", correctAnswer: "private solution" },
	}], "toolUse");
	const { manager, seen } = notesManager({
		getOpenAI: () => ({ apiKey: "fixture" }),
		getLiveContext: async input => input.profile ? "private review" : "Speak slowly.",
	}, { id: "chat_notes", kind: "teach", messages: [question] });
	await manager.start({ chatId: "chat_notes", mode: "openai", sdpOffer: "v=0\r\nm=audio 9 RTP/AVP 0" });
	assert.match(seen.instructions, /Speak slowly\./);
	assert.match(seen.instructions, /How do you form the past/);
	assert.doesNotMatch(seen.instructions, /private (review|solution)/);
	await manager.stop("chat_notes");
});

test("an unsolicited or oversized study profile never spills into voice instructions", async () => {
	let profile = "private correction";
	const host = {
		list: () => [{ id: "japanese", enabled: true, status: "active" as const }],
		call: async () => ({ text: "Read slowly.", profile }),
	};
	assert.equal(await gatherLiveContext(host, { chatId: "other" }), "Read slowly.");
	profile = "漢".repeat(4801);
	assert.equal(await gatherLiveContext(host, { chatId: "api", profile: true }), "Read slowly.");
});

test("createLiveSessionManager seeds the plugins' note once; a failing, odd or slow plugin adds nothing and never breaks or holds up the start", async () => {
	const stalled = Promise.withResolvers<{ text: string }>();
	const calls: { id: string; operation: string; input: unknown }[] = [];
	const host = {
		list: () => ["japanese", "stalled", "broken", "plain"].map((id) => ({ id, enabled: true, status: "active" as const })),
		async call(id: string, operation: string, input?: unknown) {
			calls.push({ id, operation, input });
			if (id === "japanese") return { text: SUBJECT_NOTE };
			if (id === "stalled") return stalled.promise;
			if (id === "plain") throw new Error(`Unknown plugin operation: ${operation}`);
			throw new Error("boom");
		},
	};
	const { manager, seen } = notesManager({
		getLiveContext: input => gatherLiveContext(host, input, 30),
		getLivePrompt: () => notesBase.customInstructions,
	}, { id: "chat_notes", title: "日本語", kind: "teach", messages: [], liveTranscript: notesVoiceHistory });
	const started = Date.now();
	await manager.start({ chatId: "chat_notes", sdpOffer: "v=0\r\n" });
	assert(Date.now() - started < 2000, "the stalled plugin was not waited for");
	stalled.resolve({ text: "TOO_LATE" });
	await Promise.resolve();

	assert.deepEqual(calls.map((call) => [call.id, call.operation, call.input]), ["japanese", "stalled", "broken", "plain"].map((id) => [id, "liveContext", { chatId: "chat_notes" }]));
	const seeds = seedOf(seen);
	assert.equal(seeds.length, 1);
	assert(estimateLiveContextTokens(seeds[0]!) <= LIVE_SESSION_SEED_MAX_TOKENS);
	assert(seeds[0]!.includes(`Subject notes: ${SUBJECT_NOTE}`));
	assert(seeds[0]!.includes("Prior voice chat (memory only; wait for learner):"));
	assert(!seeds[0]!.includes("TOO_LATE"));
	await manager.stop("chat_notes");
});

test("createLiveSessionManager starts without the note when the plugin host itself fails", async () => {
	for (const getLiveContext of [async () => { throw new Error("plugin host is down"); }, () => { throw new Error("plugin host is down"); }] as LiveSessionDeps["getLiveContext"][]) {
		const { manager, seen } = notesManager({ getLiveContext });
		const started = await manager.start({ chatId: "chat_notes", sdpOffer: "v=0\r\n" });
		await Promise.resolve();
		assert.equal(started.sdpAnswer, "v=0\r\n");
		const seeds = seedOf(seen);
		assert.equal(seeds.length, 1);
		assert(!seeds[0]!.includes("Subject notes"));
		assert(!seen.instructions.includes("Subject notes"));
		await manager.stop("chat_notes");
	}
});

test("createLiveSessionManager in endpoint mode puts the plugins' note in the instructions, next to the custom prompt", async () => {
	const asked: string[] = [];
	const { manager, seen } = notesManager({
		getEndpoint: () => ({ baseUrl: "https://voice.example/v1" }),
		getLivePrompt: () => "Mix Japanese and English naturally.",
		getLiveContext: async input => { assert.equal(input.profile, undefined); asked.push(input.chatId); return `${SUBJECT_NOTE}\nSecond plugin: review the te-form.`; },
	});
	await manager.start({ chatId: "chat_notes", sdpOffer: "v=0\r\n" });
	assert.deepEqual(asked, ["chat_notes"]);
	const { instructions } = seen;
	assert(instructions.includes("Subject notes from the lesson's plugins"));
	assert(instructions.includes(`${SUBJECT_NOTE}\nSecond plugin: review the te-form.`));
	assert(instructions.indexOf("Mix Japanese and English naturally.") < instructions.indexOf(SUBJECT_NOTE), "the note follows the custom prompt");
	assert.deepEqual(seedOf(seen), [], "endpoint mode sends no separate seed");
	await manager.stop("chat_notes");
});

test("createLiveSessionManager marks delegated spoken turns live: a spoken message and a spoken quiz answer", async () => {
	let messages: LhMessage[] = [{
		...assistantMessage([{ type: "toolCall", id: "call_explain", name: "explain", arguments: { type: "check", nodeId: "te-form", question: "Explain how to form the て-form of 飲む.", correctAnswer: "Change む to んで: 飲んで." } }], "toolUse"),
		id: "msg_explain",
	}];
	const runs: { type: string; options?: { live?: boolean } }[] = [];
	const { manager, seen, emit } = notesManager({
		getChat: () => ({ id: "chat_notes", title: "日本語", kind: "teach", messages }),
		runChatInput: async (_chatId, input, options) => {
			runs.push({ type: input.type, options });
			messages = []; // the question is answered
			return new Response("", { status: 200 });
		},
	});
	await manager.start({ chatId: "chat_notes", sdpOffer: "v=0\r\n" });
	emit({ type: "delegation.created", item: { type: "delegation", target: "client", id: "del_1", content: [{ type: "input_text", text: "む becomes んで so it is 飲んで" }] } });
	emit({ type: "delegation.created", item: { type: "delegation", target: "client", id: "del_2", content: [{ type: "input_text", text: "How do I say water?" }] } });
	await until(() => seen.frames.filter((frame) => frame.type === "delegation.context.append").length === 2);

	assert.deepEqual(runs, [{ type: "answer", options: { live: true } }, { type: "text", options: { live: true } }]);
	await manager.stop("chat_notes");
});
