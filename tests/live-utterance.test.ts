import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createUtteranceManager, handleUtteranceStartRequest, handleUtteranceStateRequest, handleUtteranceStopRequest, type UtteranceDeps } from "../src/server/live/utterance.ts";
import type { LiveWireEvent } from "../src/server/live/openai.ts";
import { LiveSignalingError } from "../src/server/live/transport.ts";

/** Recordings driven by hand: `calls[i].emit` plays the live service. */
function setup(t: TestContext, overrides: Partial<UtteranceDeps> = {}) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const calls: { emit: (event: LiveWireEvent) => void; closed: boolean; instructions: string; sent: object[] }[] = [];
	const manager = createUtteranceManager({
		apiKey: () => "test-key",
		createTransport: (options) => {
			const call = { emit: options.onEvent, closed: false, instructions: options.instructions, sent: [] as object[] };
			calls.push(call);
			return { sdpAnswer: "v=0 answer", connect: async () => {}, send: (payload: object) => { call.sent.push(payload); return true; }, close: async () => { call.closed = true; } };
		},
		...overrides,
	});
	/** Lets every wait of a stopping call run out. */
	const pass = async (ms: number) => { for (let left = ms; left > 0; left -= 100) { t.mock.timers.tick(100); await new Promise(setImmediate); } };
	return { manager, calls, pass };
}
const word = (delta: string, role: "user" | "assistant" = "user"): LiveWireEvent => ({ type: "speech", role, delta, start: 0, end: 1000 });

test("a recording is blind, keeps only the learner's words and takes in the last ones after Stop", async (t) => {
	const { manager, calls, pass } = setup(t);
	const { id, sdpAnswer } = await manager.start("v=0");
	assert.equal(sdpAnswer, "v=0 answer");
	assert.match(calls[0]!.instructions, /exactly as pronounced/);
	assert.deepEqual(manager.state(id), { status: "connecting", transcript: "", partial: "", speaking: false });
	calls[0]!.emit({ type: "started" });
	calls[0]!.emit(word("Ready", "assistant"));
	calls[0]!.emit(word("いぬが"));
	assert.deepEqual(manager.state(id), { status: "listening", transcript: "", partial: "いぬが", speaking: true });
	await pass(900);
	assert.deepEqual(manager.state(id), { status: "listening", transcript: "いぬが", partial: "", speaking: false });
	const stopped = manager.stop(id);
	calls[0]!.emit(word("ねこをみる"));
	await pass(2500);
	assert.equal((await stopped)?.transcript, "いぬがねこをみる");
	assert.deepEqual([calls[0]!.closed, calls[0]!.sent], [true, []]);
	calls[0]!.emit(word("遅い"));
	assert.equal(manager.state(id)?.transcript, "いぬがねこをみる", "nothing is added after the end");
});

test("silence ends empty, cancel ends at once, an unknown recording is nothing", async (t) => {
	const { manager, calls, pass } = setup(t);
	const silent = await manager.start("v=0");
	calls[0]!.emit({ type: "started" });
	const empty = manager.stop(silent.id);
	await pass(1600);
	assert.equal((await empty)?.transcript, "");
	const dropped = await manager.start("v=0");
	assert.equal((await manager.stop(dropped.id, true))?.status, "ended");
	assert.equal(manager.state("nope"), null);
	assert.equal(await manager.stop("nope"), null);
});

test("a recording ends by itself after its limit, or with the reason when the service fails", async (t) => {
	const { manager, calls } = setup(t, { maxCallMs: 5000 });
	const long = await manager.start("v=0");
	t.mock.timers.tick(5000);
	assert.equal(manager.state(long.id)?.status, "ended");
	const lost = await manager.start("v=0");
	calls[1]!.emit({ type: "error", message: "The Live Voice connection dropped." });
	assert.equal(manager.state(lost.id)?.error, "The Live Voice connection dropped.");
});

test("two recordings at a time, none without a key, and a failed start says why and frees its place", async (t) => {
	const { manager } = setup(t);
	const first = await manager.start("v=0");
	await manager.start("v=0");
	await assert.rejects(manager.start("v=0"), { code: "busy" });
	await manager.stop(first.id, true);
	await manager.start("v=0");
	await assert.rejects(createUtteranceManager({ apiKey: () => undefined, createTransport: () => { throw new Error("no"); } }).start("v=0"), { code: "not_connected" });
	const failing = createUtteranceManager({ apiKey: () => "k", createTransport: () => ({ sdpAnswer: undefined, connect: async () => { throw new LiveSignalingError(401, "GPT Live did not start (401)."); }, send: () => false, close: async () => {} }) });
	for (let i = 0; i < 3; i++) await assert.rejects(failing.start("v=0"), { code: "connect_failed", message: "GPT Live did not start (401)." });
});

test("the HTTP handlers start, read and stop a recording", async (t) => {
	const { manager, calls, pass } = setup(t);
	const url = "http://app.test/api/live/utterance";
	const post = (body: string) => handleUtteranceStartRequest(new Request(url, { method: "POST", body }), manager);
	assert.deepEqual([(await post("not json")).status, (await post("{}")).status], [400, 400]);
	const { id } = await (await post(JSON.stringify({ sdpOffer: "v=0" }))).json() as { id: string };
	calls[0]!.emit({ type: "started" });
	calls[0]!.emit(word("みず"));
	assert.equal((await handleUtteranceStateRequest(new Request(`${url}?id=${id}`), manager).json()).partial, "みず");
	const stopping = handleUtteranceStopRequest(new Request(`${url}?id=${id}`, { method: "DELETE" }), manager);
	await pass(2500);
	assert.deepEqual(await (await stopping).json(), { status: "ended", transcript: "みず", partial: "", speaking: false });
	assert.equal(handleUtteranceStateRequest(new Request(`${url}?id=nope`), manager).status, 404);
	assert.equal((await handleUtteranceStopRequest(new Request(url, { method: "DELETE" }), manager)).status, 404);
});
