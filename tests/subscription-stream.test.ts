import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { normalizeContext, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { piModels, piEngineForSpec } from "../src/agent/models.ts";
import { NATIVE_SUBSCRIPTIONS, type NativeSubscriptionSnapshot } from "../src/core/contracts/subscriptions.ts";
import { refreshSubscriptionModels, nativeSubscriptionModels, subscriptionAbortController, subscriptionRequest } from "../src/agent/subscription-bridge.ts";
import { subscriptionHistory } from "../src/agent/subscription-stream.ts";
import { parseSettingsBody } from "../src/server/settings-body.ts";
import { resolveConversationSpec } from "../src/core/settings-resolution.ts";
import { catalogContextLimits, modelCatalog } from "../src/server/model-catalog.ts";
import { effectiveThresholdTokens } from "../src/server/compaction.ts";
import { runSubagent } from "../src/agent/subagents/pi-run.ts";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { backgroundCaptureDir, backgroundCaptureStream, createBackgroundCapture } from "../src/agent/background-capture.ts";

const originalSend = Object.getOwnPropertyDescriptor(process, "send"), originalConnected = Object.getOwnPropertyDescriptor(process, "connected");
const marker = process.env.LH_DESKTOP_SERVER, secret = process.env.LH_DESKTOP_API_SECRET;
const xaiKey = process.env.XAI_API_KEY, copilotKey = process.env.COPILOT_GITHUB_TOKEN, anthropicKey = process.env.ANTHROPIC_API_KEY;
const CODEX_JWT = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_fixture" } })).toString("base64url")}.sig`;
let revision = 1, denied = false, sends = 0;
const context = normalizeContext({ messages: [{ role: "user", content: "Offline fixture", timestamp: 0 }] });
function snapshot(background = true): NativeSubscriptionSnapshot {
	return {
		statuses: NATIVE_SUBSCRIPTIONS.map((p) => ({ providerId: p.providerId, available: true, connected: true, pending: false, allowBackgroundUse: background, connectionId: `fixture-${p.providerId}`, epoch: 1, authorityRevision: 1, revision })),
		models: Object.fromEntries(NATIVE_SUBSCRIPTIONS.map((p) => [p.providerId, piModels().getModels(p.providerId)])),
	};
}
const emit = (value: unknown) => (process.emit as (event: string, value: unknown) => boolean)("message", value);
before(async () => {
	process.env.LH_DESKTOP_SERVER = "1"; process.env.LH_DESKTOP_API_SECRET = "d".repeat(64);
	process.env.XAI_API_KEY = "fixture-must-never-be-used"; process.env.COPILOT_GITHUB_TOKEN = "fixture-api-route-only"; process.env.ANTHROPIC_API_KEY = "fixture-must-never-be-used";
	Object.defineProperty(process, "connected", { configurable: true, value: true });
	Object.defineProperty(process, "send", { configurable: true, value: (message: any, callback?: () => void) => {
		sends++; queueMicrotask(() => emit({ channel: "lh:subscriptions", id: message.id, op: message.op, ...(denied && message.op === "lease" ? { ok: false, error: "fixture expired refresh" } : { ok: true, value: message.op === "snapshot" ? snapshot() : { scope: message.scope, auth: { apiKey: message.scope.providerId === "anthropic" ? "sk-ant-oat01-fixture-oauth-only" : message.scope.providerId === "openai-codex" ? CODEX_JWT : "fixture-oauth-only", ...(message.scope.providerId === "github-copilot" ? { baseUrl: "https://api.business.githubcopilot.com", headers: { "x-fixture-auth": "native-retained" } } : {}) } } }) }));
		callback?.(); return true;
	} });
	await refreshSubscriptionModels();
});
after(() => {
	if (originalSend) Object.defineProperty(process, "send", originalSend); else delete process.send;
	if (originalConnected) Object.defineProperty(process, "connected", originalConnected); else delete (process as { connected?: boolean }).connected;
	for (const [key, value] of [["LH_DESKTOP_SERVER", marker], ["LH_DESKTOP_API_SECRET", secret], ["XAI_API_KEY", xaiKey], ["COPILOT_GITHUB_TOKEN", copilotKey], ["ANTHROPIC_API_KEY", anthropicKey]]) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
});
test("logical subscription routes are separate catalog entries without rewriting native API models", () => {
	for (const p of NATIVE_SUBSCRIPTIONS) {
		assert(nativeSubscriptionModels().some((m) => m.provider === p.logicalId));
		assert(piModels().getModels(p.providerId).every((m) => m.provider === p.providerId));
	}
});
test("the long Codex window reaches the meter and compactor, without expanding ChatGPT or API-key billing", () => {
	const provider = "openai-codex-subscription";
	const catalog = modelCatalog().models;
	const limits = catalogContextLimits();
	for (const id of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"]) {
		const { model } = piEngineForSpec({ provider, id }, false);
		assert.equal(catalog.find(m => m.provider === provider && m.id === id)?.contextWindow, 1_000_000);
		assert.equal(limits.get(`${provider}:${id}`), model.contextWindow);
		assert.equal(effectiveThresholdTokens(850_000, model.contextWindow, model), 850_000);
		assert.equal(effectiveThresholdTokens(1_000_000, model.contextWindow, model), 872_000);
		assert.equal(model.maxTokens, 128_000);
	}
	const api = piModels().getModel("openai", "gpt-6.3-astra")!;
	assert.equal(effectiveThresholdTokens(1_000_000, api.contextWindow, api), api.contextWindow - 16_384);
	assert.notEqual(api.contextWindow, 1_000_000);
	assert.equal(effectiveThresholdTokens(1_000_000, 500_000, { ...api, provider: "chatgpt", maxTokens: 4096 }), 500_000 - 16_384);
});

test("GPT-6.3 Astra uses Codex at max effort even when the OpenAI API model has the same id", async () => {
	const id = "gpt-6.3-astra";
	assert.equal(piModels().getModel("openai", id)?.api, "openai-responses");
	const engine = piEngineForSpec({ provider: "openai-codex-subscription", id, thinkingLevel: "max" }, false);
	const requests: { origin: string; account: string | null; model: string; effort: string }[] = [];
	await engine.streamFn(engine.model, context, {
		fetch: async (input, init) => {
			const request = new Request(input, init);
			const bytes = Buffer.from(await request.arrayBuffer());
			const body = JSON.parse((request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes).toString());
			requests.push({ origin: new URL(request.url).origin, account: request.headers.get("chatgpt-account-id"), model: body.model, effort: body.reasoning.effort });
			return new Response(null, { status: 403 });
		},
	}).result();
	assert.deepEqual(requests, [{ origin: "https://chatgpt.com", account: "acct_fixture", model: id, effort: "max" }]);
});

test("only foreground Codex Fast sends priority, including after a payload override", async () => {
	const model = { provider: "openai-codex-subscription", id: "gpt-6.3-astra" };
	for (const id of ["gpt-6.2-sol", "gpt-6.1-terra"]) {
		assert.equal(parseSettingsBody({ model: { ...model, id }, codexSpeed: "fast" }).ok, true);
	}
	for (const other of [{ ...model, provider: "openai" }, { ...model, provider: "anthropic-subscription" }, { ...model, id: "unknown" }]) {
		assert.equal(parseSettingsBody({ model: other, codexSpeed: "fast" }).ok, false);
	}
	assert.equal(parseSettingsBody({ model, codexSpeed: "ultrafast" }).ok, false);
	let background = false;
	const requests: { model: string; service_tier?: string }[] = [];
	const build = (fast: boolean) => {
		const parsed = parseSettingsBody({ model, ...(fast ? { codexSpeed: "fast" } : {}) });
		assert(parsed.ok);
		const engine = piEngineForSpec(resolveConversationSpec(parsed.settings, null)!, () => background);
		return () => engine.streamFn(engine.model, context, {
			onPayload: raw => ({ ...raw as object, service_tier: "scale" }),
			fetch: async (input, init) => {
				const request = new Request(input, init);
				const raw = Buffer.from(await request.arrayBuffer());
				const payload = JSON.parse((request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(raw) : raw).toString());
				requests.push({ model: payload.model, service_tier: payload.service_tier });
				return Response.json({ error: { message: "unsupported service_tier" } }, { status: 400 });
			},
		}).result();
	};
	const accelerated = build(true);
	const refused = await accelerated();
	assert.match(refused.errorMessage!, /Turn off Fast/);
	assert.equal(requests.length, 1, "no retry or fallback billing");
	background = true;
	await accelerated();
	background = false;
	await build(false)();
	assert.deepEqual(requests, ["priority", undefined, undefined].map(service_tier => ({ model: model.id, service_tier })));
});

for (const p of NATIVE_SUBSCRIPTIONS) test(`${p.providerId}: every SDK transport keeps native identity, account auth and selected model before dispatch`, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-subscription-capture-"));
	const previousDir = backgroundCaptureDir.current, previousFlag = process.env.LH_BACKGROUND_CAPTURE;
	backgroundCaptureDir.current = dir; process.env.LH_BACKGROUND_CAPTURE = "researcher";
	t.after(() => {
		backgroundCaptureDir.current = previousDir;
		if (previousFlag === undefined) delete process.env.LH_BACKGROUND_CAPTURE; else process.env.LH_BACKGROUND_CAPTURE = previousFlag;
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const models = piModels().getModels(p.providerId);
	for (const api of new Set(models.map((model) => model.api))) {
		// Use a known beta-bearing model for Anthropic rather than relying on catalog order.
		const native = models.find((model) => model.api === api && (api !== "anthropic-messages" || model.id === "claude-fable-5.1")) ?? models.find(model => model.api === api);
		assert.ok(native, `Missing test model for ${p.providerId}/${api}`);
		const engine = piEngineForSpec({ provider: p.logicalId, id: native.id }, false);
		let requests = 0, adapterProvider: string | undefined;
		const wire: { request?: Request; body?: { model?: unknown } } = {};
		const runId = `${p.providerId}-${native.api}`;
		const capture = createBackgroundCapture({ role: "researcher", runId })!;
		const result = await backgroundCaptureStream(engine.streamFn, capture)(engine.model, context, {
			...(p.providerId === "anthropic" ? { sessionId: "claude-replay-fixture" } : {}),
			onPayload: (raw, selected) => { adapterProvider = selected.provider; return { ...raw as object, model: "caller-cannot-replace-selected" }; },
			fetch: async (input, init) => {
				requests++;
				wire.request = new Request(input, init);
				wire.body = wire.request.headers.get("content-encoding") === "zstd"
					? JSON.parse(zstdDecompressSync(new Uint8Array(await wire.request.arrayBuffer())).toString("utf8"))
					: await wire.request.json();
				return new Response('{"error":{"message":"private-fixture-provider-detail"}}', { status: 401, headers: { "content-type": "application/json" } });
			},
		}).result();
		// Assertions belong outside the adapter: it sanitizes transport errors,
		// so a thrown assertion inside fetch could masquerade as the expected 401.
		assert.equal(adapterProvider, p.providerId);
		assert.equal(requests, 1);
		assert.ok(wire.request);
		const bearer = p.providerId === "anthropic" ? "sk-ant-oat01-fixture-oauth-only" : p.providerId === "openai-codex" ? CODEX_JWT : "fixture-oauth-only";
		assert.equal(wire.request.headers.get("authorization"), `Bearer ${bearer}`);
		assert.equal(wire.body?.model, native.id);
		if (p.providerId === "github-copilot") {
			assert.equal(new URL(wire.request.url).origin, "https://api.business.githubcopilot.com");
			assert.equal(wire.request.headers.get("x-fixture-auth"), "native-retained");
		} else if (p.providerId === "anthropic") {
			assert.equal(new URL(wire.request.url).origin, "https://api.anthropic.com");
			assert.equal(wire.request.headers.get("x-api-key"), null);
			assert.match(wire.request.headers.get("anthropic-beta") ?? "", /oauth-2025-04-20/);
			assert.equal("thread" in wire.body, false, "rotating OAuth credentials keep full replay");
		} else if (p.providerId === "openai-codex") {
			assert.equal(new URL(wire.request.url).origin, "https://chatgpt.com");
			assert.equal(wire.request.headers.get("chatgpt-account-id"), "acct_fixture");
		} else assert.equal(new URL(wire.request.url).origin, "https://api.x.ai");
		assert.equal(result.provider, p.logicalId); assert.equal(result.stopReason, "error");
		assert(!result.errorMessage?.includes("private-fixture-provider-detail")); assert(result.errorMessage?.includes("No API-key fallback"));
		capture.reply(result); capture.finish();
		const record = JSON.parse(fs.readFileSync(path.join(dir, `researcher-${runId}.json`), "utf8"));
		const payload = record.request.payload;
		assert.equal(payload.model, native.id, "capture sees the enforced selection, not the caller replacement");
		if (api === "anthropic-messages") {
			// pi-ai 1.10.0 puts Anthropic beta flags on params (observed by onPayload) when
			// compat.supportsMidConvoEffort is true; @anthropic-ai/sdk lifts `betas` out of
			// the HTTP JSON body into the `anthropic-beta` header.
			const { betas, ...body } = payload;
			const sent = wire.request.headers.get("anthropic-beta")?.split(/,\s*/) ?? [];
			for (const beta of betas ?? []) assert.ok(sent.includes(beta), `missing anthropic-beta: ${beta}`);
			if (native.id === "claude-fable-5.1") assert.ok(sent.includes("mid-conversation-output-config-2026-07-01") && sent.includes("thinking-binding-controls-2026-08-01"));
			assert.deepEqual(wire.body, body);
		} else {
			assert.deepEqual(wire.body, payload);
		}
		assert.equal(record.request.model.provider, p.logicalId);
		assert(!JSON.stringify(record).includes("fixture-oauth-only"));
		assert(!JSON.stringify(record).includes("native-retained"));
	}
});
test("failed OAuth lease never dispatches despite valid-looking ambient keys; forbidden auth overrides do not dispatch", async () => {
	let requests = 0; denied = true;
	try {
		for (const p of NATIVE_SUBSCRIPTIONS) {
			const model = piModels().getModels(p.providerId)[0]!, engine = piEngineForSpec({ provider: p.logicalId, id: model.id }, false);
			const fetch = async () => { requests++; throw new Error("must not dispatch"); };
			assert.equal((await engine.streamFn(engine.model, context, { fetch }).result()).stopReason, "error");
			assert.equal((await engine.streamFn(engine.model, context, { fetch, headers: { AUTHORIZATION: null } }).result()).stopReason, "error");
		}
		assert.equal(requests, 0);
	} finally { denied = false; }
});
test("a helper refused before dispatch reports no phantom usage or extraction step", async () => {
	denied = true; let usage = 0, steps = 0;
	try {
		const model = piModels().getModels("xai")[0]!, engine = piEngineForSpec({ provider: "xai-subscription", id: model.id });
		await assert.rejects(runSubagent([], { role: "researcher", engine, systemPrompt: "Offline fixture", prompt: "Do not dispatch", maxTurns: 1, onUsage: () => { usage++; }, onAssistantMessage: () => { steps++; } }));
		assert.equal(usage, 0); assert.equal(steps, 0);
	} finally { denied = false; }
});
test("history treatment distinguishes the same model through API and subscription, retaining only own reasoning signatures", () => {
	const native = piModels().getModels("xai")[0]!;
	const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const message: AssistantMessage = { role: "assistant", provider: "xai", api: native.api, model: native.id, timestamp: 0, stopReason: "stop", usage, content: [{ type: "thinking", thinking: "", thinkingSignature: '{"encrypted_content":"private-api-signature"}', redacted: true }] };
	const own: AssistantMessage = { ...message, provider: "xai-subscription", content: [{ type: "thinking", thinking: "", thinkingSignature: '{"encrypted_content":"own-signature"}', redacted: true }] };
	const logical: Model<Api> = { ...native, provider: "xai-subscription" };
	const transformed = subscriptionHistory(normalizeContext({ messages: [message, own] }), logical, "xai");
	assert.deepEqual((transformed.messages[0] as AssistantMessage).content, []);
	assert.equal((transformed.messages[1] as AssistantMessage).content[0]!.type, "thinking");
	assert.equal(message.content.length, 1);
});
test("background invalidation is provider-specific and preserves foreground controllers; stale updates cannot reenable it", () => {
	const foreground = subscriptionAbortController("xai", false), background = subscriptionAbortController("xai", true), other = subscriptionAbortController("github-copilot", true);
	revision++; const next = snapshot(); next.statuses.find((s) => s.providerId === "xai")!.allowBackgroundUse = false;
	emit({ channel: "lh:subscriptions", op: "changed", snapshot: next });
	assert(!foreground.controller.signal.aborted); assert(background.controller.signal.aborted); assert(!other.controller.signal.aborted);
	const stale = snapshot(); stale.statuses.forEach((s) => { s.revision = 0; }); emit({ channel: "lh:subscriptions", op: "changed", snapshot: stale });
	foreground.release(); background.release(); other.release();
});
test("framework IPC alone cannot request subscription credentials or retain a usable catalog", async () => {
	const previous = sends; delete process.env.LH_DESKTOP_SERVER;
	await assert.rejects(subscriptionRequest("snapshot"), /desktop app/); assert.equal(sends, previous); assert.deepEqual(nativeSubscriptionModels(), []);
	process.env.LH_DESKTOP_SERVER = "1";
});
