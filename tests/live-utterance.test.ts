import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createUtteranceManager,
	handleUtteranceStartRequest,
	handleUtteranceStateRequest,
	handleUtteranceStopRequest,
	UtteranceError,
	type UtteranceDeps,
} from "../src/server/live/utterance.ts";
import type { LiveWireEvent } from "../src/server/live/protocol.ts";
import { LiveSignalingError } from "../src/server/live/transport.ts";

type Emit = (event: LiveWireEvent) => void;

/** A manager whose calls are driven by hand: `calls[i].emit` plays the live service. */
function setup(overrides: Partial<UtteranceDeps> = {}) {
	const calls: { emit: Emit; closed: boolean; instructions: string; sessionId: string; sent: object[] }[] = [];
	const manager = createUtteranceManager({
		getEndpoint: () => undefined,
		leaseCodexAuth: async () => ({ accessToken: "token" }),
		createTransport: (options) => {
			const call = { emit: options.onEvent, closed: false, instructions: options.instructions, sessionId: options.sessionId, sent: [] as object[] };
			calls.push(call);
			return { sdpAnswer: "v=0\r\ns=answer\r\n", connect: async () => {}, send: async (payload: object) => { call.sent.push(payload); }, close: async () => { call.closed = true; } };
		},
		settleMs: 40,
		firstSignMs: 40,
		...overrides,
	});
	return { manager, calls };
}

const word = (text: string): LiveWireEvent => ({ type: "input_transcript.added", item: { text } });
const userDone = (transcript: string): LiveWireEvent => ({ type: "turn.done", turn: { role: "user", transcript } });

test("a spoken answer is written down from the learner's turns, and the model's reply is ignored", async () => {
	const { manager, calls } = setup();
	const { id, sdpAnswer } = await manager.start({ sdpOffer: "v=0\r\ns=offer\r\n" });
	assert.equal(sdpAnswer, "v=0\r\ns=answer\r\n");
	// Without a context the call is given no task at all.
	assert.deepEqual([calls[0]!.instructions, calls[0]!.sessionId, calls[0]!.sent], ["", `utterance-${id}`, []]);
	assert.deepEqual(manager.state(id), { status: "connecting", transcript: "", partial: "", speaking: false });

	calls[0]!.emit({ type: "session.started", session: { id: "rtc_1" } });
	assert.equal(manager.state(id)!.status, "listening");
	calls[0]!.emit({ type: "turn.created", turn: { id: "t1", role: "user", transcript: "先生が" } });
	calls[0]!.emit(word("先生が"));
	calls[0]!.emit(word("駅に"));
	assert.deepEqual(manager.state(id), { status: "listening", transcript: "", partial: "先生が駅に", speaking: true });
	calls[0]!.emit(userDone("先生が駅に"));
	// The learner paused inside the sentence and went on: a second stretch.
	calls[0]!.emit({ type: "turn.created", turn: { id: "t2", role: "assistant", transcript: "いいですね" } });
	calls[0]!.emit({ type: "turn.done", turn: { role: "assistant", transcript: "いいですね。どこに行きますか?" } });
	calls[0]!.emit(word("行く"));
	calls[0]!.emit(userDone("行く"));
	assert.deepEqual(manager.state(id), { status: "listening", transcript: "先生が駅に行く", partial: "", speaking: false });

	assert.deepEqual(await manager.stop(id), { status: "ended", transcript: "先生が駅に行く", partial: "", speaking: false });
	assert.equal(calls[0]!.closed, true);
	// The text stays readable for a client that asks once more.
	assert.deepEqual(manager.state(id), { status: "ended", transcript: "先生が駅に行く", partial: "", speaking: false });
	assert.equal(manager.state("nope"), null);
	assert.equal(await manager.stop("nope"), null);
});

test("a context is sent once the call is up, and the learner's turn starts after the model has acknowledged it", async () => {
	const { manager, calls } = setup({ readyMs: 40 });
	const { id } = await manager.start({ sdpOffer: "v=0", context: "  Write what is said in hiragana.  " });
	// Not in the opening request, where the model would never see it.
	assert.equal(calls[0]!.instructions, "");
	assert.deepEqual(calls[0]!.sent, [{ type: "session.context.append", content: [{ type: "input_text", text: "Write what is said in hiragana." }] }]);
	calls[0]!.emit({ type: "session.started", session: { id: "rtc_1" } });
	assert.equal(manager.state(id)!.status, "preparing");
	// Anything picked up before the acknowledgement is not the learner's answer.
	calls[0]!.emit(word("ノイズ"));
	calls[0]!.emit(userDone("ノイズ"));
	assert.deepEqual(manager.state(id), { status: "preparing", transcript: "", partial: "", speaking: false });
	calls[0]!.emit({ type: "turn.done", turn: { role: "assistant", transcript: "Ready." } });
	assert.equal(manager.state(id)!.status, "listening");
	calls[0]!.emit(word("いぬが"));
	calls[0]!.emit(userDone("いぬがすきだ"));
	assert.deepEqual(await manager.stop(id), { status: "ended", transcript: "いぬがすきだ", partial: "", speaking: false });

	// A model that never acknowledges does not keep the learner waiting for ever.
	const silent = await manager.start({ sdpOffer: "v=0", context: "Write kana." });
	calls[1]!.emit({ type: "session.started", session: { id: "rtc_2" } });
	assert.equal(manager.state(silent.id)!.status, "preparing");
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(manager.state(silent.id)!.status, "listening");
	await assert.rejects(manager.start({ sdpOffer: "v=0", context: "x".repeat(1501) }), (error: unknown) => error instanceof UtteranceError && error.status === 400);
});

test("stopping waits for the stretch of speech the model is still writing down", async () => {
	const { manager, calls } = setup({ settleMs: 500 });
	const { id } = await manager.start({ sdpOffer: "v=0" });
	calls[0]!.emit({ type: "session.started", session: { id: "rtc_1" } });
	calls[0]!.emit(word("犬が"));
	const stopped = manager.stop(id);
	setTimeout(() => { calls[0]!.emit(word("好きだ")); calls[0]!.emit(userDone("犬が好きだ")); }, 20);
	assert.deepEqual(await stopped, { status: "ended", transcript: "犬が好きだ", partial: "", speaking: false });
});

test("a stretch the model never finishes still counts by its words", async () => {
	const { manager, calls } = setup({ settleMs: 30 });
	const { id } = await manager.start({ sdpOffer: "v=0" });
	calls[0]!.emit(word("犬が"));
	calls[0]!.emit(word("好き"));
	const began = Date.now();
	assert.deepEqual(await manager.stop(id), { status: "ended", transcript: "犬が好き", partial: "", speaking: false });
	assert.ok(Date.now() - began >= 25, "it waited for the model before giving up");
	// A call that is not listening yet has nothing to wait for.
	const quiet = await manager.start({ sdpOffer: "v=0" });
	const at = Date.now();
	assert.deepEqual(await manager.stop(quiet.id), { status: "ended", transcript: "", partial: "", speaking: false });
	assert.ok(Date.now() - at < 25);
});

test("stopping right after a short sentence waits for the model's first sign of it", async () => {
	const { manager, calls } = setup({ firstSignMs: 300, settleMs: 300 });
	const listening = async () => {
		const { id } = await manager.start({ sdpOffer: "v=0" });
		calls.at(-1)!.emit({ type: "session.started", session: { id: "rtc" } });
		return { id, emit: calls.at(-1)!.emit };
	};
	// 犬が好きだ was said and Stop pressed at once: the model has reported nothing yet.
	const short = await listening();
	const stopped = manager.stop(short.id);
	setTimeout(() => short.emit({ type: "turn.created", turn: { id: "t1", role: "user", transcript: "" } }), 20);
	setTimeout(() => { short.emit(word("犬が好きだ")); short.emit(userDone("犬が好きだ")); }, 60);
	assert.deepEqual(await stopped, { status: "ended", transcript: "犬が好きだ", partial: "", speaking: false });

	// Nothing was said: the wait is bounded and the answer is empty.
	const silent = await listening();
	const began = Date.now();
	assert.deepEqual(await manager.stop(silent.id), { status: "ended", transcript: "", partial: "", speaking: false });
	assert.ok(Date.now() - began >= 280 && Date.now() - began < 600, "one bounded wait for a first sign, none for a stretch that never began");

	// A sentence that is already written down is returned without waiting.
	const done = await listening();
	done.emit(word("ねこ"));
	done.emit(userDone("ねこ"));
	const at = Date.now();
	assert.equal((await manager.stop(done.id))!.transcript, "ねこ");
	assert.ok(Date.now() - at < 100);
});

test("a call ends by itself after its time limit, and a service error ends it with the reason", async () => {
	const { manager, calls } = setup({ maxCallMs: 30 });
	const { id } = await manager.start({ sdpOffer: "v=0" });
	calls[0]!.emit(userDone("ねこ"));
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.deepEqual(manager.state(id), { status: "ended", transcript: "ねこ", partial: "", speaking: false });
	assert.equal(calls[0]!.closed, true);

	const second = await manager.start({ sdpOffer: "v=0" });
	calls[1]!.emit({ type: "error", message: "session expired" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(manager.state(second.id), { status: "ended", transcript: "", partial: "", speaking: false, error: "session expired" });
});

test("only two recordings are open at a time, and an ended one frees its place", async () => {
	const { manager } = setup();
	const first = await manager.start({ sdpOffer: "v=0" });
	await manager.start({ sdpOffer: "v=0" });
	await assert.rejects(manager.start({ sdpOffer: "v=0" }), (error: unknown) => error instanceof UtteranceError && error.status === 429 && error.code === "busy");
	await manager.stop(first.id);
	await manager.start({ sdpOffer: "v=0" });
});

test("a failed start leaves nothing behind and says why", async () => {
	const failing = (error: Error) => setup({ createTransport: () => ({ sdpAnswer: undefined, connect: async () => { throw error; }, send: async () => {}, close: async () => {} }) }).manager;
	await assert.rejects(failing(new LiveSignalingError(401, "Codex live signaling failed (401)")).start({ sdpOffer: "v=0" }), (error: unknown) => error instanceof UtteranceError && error.status === 502 && error.code === "signaling_failed");
	await assert.rejects(failing(new UtteranceError(503, "not_connected", "Reconnect in Providers.")).start({ sdpOffer: "v=0" }), (error: unknown) => error instanceof UtteranceError && error.status === 503);
	await assert.rejects(failing(new Error("socket closed")).start({ sdpOffer: "v=0" }), (error: unknown) => error instanceof UtteranceError && error.code === "connect_failed" && error.message === "socket closed");
	// No answer from the service.
	const { manager } = setup({ createTransport: () => ({ sdpAnswer: undefined, connect: async () => {}, send: async () => {}, close: async () => {} }) });
	await assert.rejects(manager.start({ sdpOffer: "v=0" }), (error: unknown) => error instanceof UtteranceError && error.code === "missing_answer");
	// Failed starts hold no place: two more recordings still fit.
	const busy = failing(new Error("x"));
	for (let i = 0; i < 4; i++) await assert.rejects(busy.start({ sdpOffer: "v=0" }), (error: unknown) => error instanceof UtteranceError && error.code === "connect_failed");
	await assert.rejects(setup().manager.start({ sdpOffer: "  " }), (error: unknown) => error instanceof UtteranceError && error.status === 400);
});

test("API speaking is blind and accepts late fragments through Stop, not replies or previous takes", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let configured = false;
	const { manager, calls } = setup({ getOpenAI: () => ({ apiKey: configured ? "test-key" : undefined }) });
	const start = (mode?: string) => manager.start({ sdpOffer: "v=0", mode, context: "answer key: 犬は猫を見る" });
	await assert.rejects(start("openai"), { code: "not_connected" });
	configured = true;
	await assert.rejects(start(), { code: "voice_changed" });
	await assert.rejects(start("codex"), { code: "voice_changed" });
	const { id } = await start("openai");
	const call = calls[0]!;
	assert.doesNotMatch(call.instructions, /犬|猫|Ready/);
	assert.deepEqual(call.sent, []);
	call.emit({ type: "session.started", session: { id: "live_test" } });
	assert.equal(manager.state(id)?.status, "listening");
	const fragment = (delta: string, role: "user" | "assistant" = "user") => call.emit({ type: "speech.delta", role, delta, start: 0, end: 1000 });
	fragment("Ready", "assistant");
	fragment("いぬが");
	assert.equal(manager.state(id)?.partial, "いぬが");
	t.mock.timers.tick(900);
	assert.equal(manager.state(id)?.transcript, "いぬが");
	const result = manager.stop(id);
	fragment("ねこをみる");
	t.mock.timers.tick(900);
	assert.equal((await result)?.transcript, "いぬがねこをみる");
	const silent = await start("openai");
	calls[1]!.emit({ type: "session.started", session: { id: "live_other" } });
	const empty = manager.stop(silent.id);
	t.mock.timers.tick(100);
	assert.equal((await empty)?.transcript, "");
	const cancelled = await start("openai");
	await manager.stop(cancelled.id, true);
	assert.equal(calls[2]!.closed, true);
	calls[2]!.emit({ type: "speech.delta", role: "user", delta: "遅い", start: 5, end: 20 });
	assert.equal(manager.state(cancelled.id)?.transcript, "");
});

test("the HTTP handlers start, read and stop a recording", async () => {
	const { manager, calls } = setup();
	const post = (body: string) => handleUtteranceStartRequest(new Request("http://app.test/api/live/utterance", { method: "POST", body }), manager);
	assert.equal((await post("not json")).status, 400);
	assert.deepEqual([(await post("{}")).status, await (await post("{}")).json()], [400, { error: "sdpOffer is required", code: "bad_request" }]);
	const started = await post(JSON.stringify({ sdpOffer: "v=0\r\n", context: 7 }));
	const { id, sdpAnswer } = (await started.json()) as { id: string; sdpAnswer: string };
	assert.deepEqual([started.status, sdpAnswer], [200, "v=0\r\ns=answer\r\n"]);
	calls[0]!.emit(userDone("水を飲みたいです"));
	const read = handleUtteranceStateRequest(new Request(`http://app.test/api/live/utterance?id=${id}`), manager);
	assert.deepEqual([read.status, await read.json()], [200, { status: "connecting", transcript: "水を飲みたいです", partial: "", speaking: false }]);
	const stopped = await handleUtteranceStopRequest(new Request(`http://app.test/api/live/utterance?id=${id}`, { method: "DELETE" }), manager);
	assert.deepEqual([stopped.status, await stopped.json()], [200, { status: "ended", transcript: "水を飲みたいです", partial: "", speaking: false }]);
	assert.equal(handleUtteranceStateRequest(new Request("http://app.test/api/live/utterance?id=nope"), manager).status, 404);
	assert.equal((await handleUtteranceStopRequest(new Request("http://app.test/api/live/utterance", { method: "DELETE" }), manager)).status, 404);
});
