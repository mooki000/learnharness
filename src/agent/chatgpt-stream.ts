import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, StreamFunction, TranscriptContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import { chatGPTAbortController, chatGPTScope, chatGPTScopeCurrent, chatGPTLease, chatGPTDenial } from "./chatgpt-bridge.ts";
import type { AdmissionScope, ChatGPTDispatchLifecycle } from "./chatgpt-request-cycle.ts";
import { capturePreparedBackgroundPayload } from "./background-capture.ts";
import { codexSpeedsFor, type CodexSpeed } from "../core/codex-speed.ts";

const USAGE = "https://chatgpt.com/settings/usage";
export const CHATGPT_IMAGE_BYTE_BUDGET = 30 * 1024 * 1024;
const OMITTED_IMAGE_NOTE = "[Image omitted to stay within request size limit.]";

export function chatGPTStreamError(message: string): string {
	if (/\b413\b|payload too large|request too large|entity too large|body too large|request_too_large/i.test(message)) return "ChatGPT request exceeded the size limit (HTTP 413). Start a new session or use smaller images. No API-key fallback was used.";
	if (/subscription_sharing_usage_limit_exceeded|quota|429/.test(message)) return `ChatGPT plan usage limit reached. Manage usage at ${USAGE}. No API-key fallback was used.`;
	if (/scope|authorization_context|permission/.test(message)) return "ChatGPT plan permission is missing. Reconnect in Providers and authorize plan use. No API-key fallback was used.";
	if (/service_tier|ultrafast|priority tier/.test(message)) return "ChatGPT refused the selected speed for this account or model. Select Standard and try again. No API-key fallback was used.";
	if (/expired|invalid_grant|401|invalid_user/.test(message)) return "Your ChatGPT session expired. Reconnect in Providers. No API-key fallback was used.";
	if (/background|Background/.test(message)) return "ChatGPT background use is off in this app. Enable Allow background use for all ChatGPT accounts in Providers to run this work. No API-key fallback was used.";
	if (/eligible|403/.test(message)) return "This ChatGPT account or workspace does not permit this request. Check ChatGPT settings; reconnecting may not change eligibility.";
	if (/cancel|abort|closed|disconnect/i.test(message)) return "ChatGPT request cancelled or connection closed. No API-key fallback was used.";
	if (/catalog|model/.test(message)) return "The selected model is unavailable for this ChatGPT account. Refresh Providers and explicitly choose an available model. No API-key fallback was used.";
	if (/incomplete|terminal|interrupted|stop reason/.test(message)) return "ChatGPT returned an incomplete response. Retry when ready; no API-key fallback was used.";
	return UNRECOGNISED;
}
const UNRECOGNISED = "ChatGPT request failed. Check your connection and ChatGPT usage, then retry. No API-key fallback was used.";

/** Words an error is made of. A provider's message is logged as these words only, in order, with
 * everything else (names, numbers, quoted request text, credentials) shown as "·". */
const ERROR_WORDS = new Set(("a after again allowed an and api are at auth authentication available bad balance be been billing blocked by can cannot certificate challenge chatgpt client closed cloudflare codex connection content context country credits days deactivated denied deprecated disabled dns effort enabled encrypted error errors exceeded expired failed fetch field for forbidden function gateway has have hours in include input instructions internal invalid is later length limit limits login long many max maximum minutes missing model models must namespace network no not of on only organization out outdated output overloaded param parameter parameters permission plan please priority quota rate reached reasoning region removed request requests required reset response retry seconds server service session should socket store stream summary supported suspended terminated the this tier timed timeout tls to token tokens too tool tools try type unauthorized unavailable unexpected unknown unsupported update upgrade usage using value values verification verify version was when window with workspace you your").split(" "));

/** What the server log may say about a failure no rule above recognised. A provider's error text can
 * echo the request (private lesson text) and credentials, so of it only the HTTP status, code-like
 * words and plain error vocabulary are kept; the app's own refusals are short fixed sentences and are
 * kept, minus addresses and anything long enough to be a credential. */
export function chatGPTFailureForLog(message: string, fromProvider: boolean): string {
	if (!fromProvider) return message.replace(/\S+@\S+/g, "…").replace(/\S{24,}/g, "…").replace(/\s+/g, " ").slice(0, 200) || "(no message)";
	const status = /\b([1-5]\d\d)\b/.exec(message)?.[1];
	const kept: string[] = [];
	for (const word of message.match(/[A-Za-z_]+[A-Za-z0-9_]*|\S/g)?.slice(0, 80) ?? []) {
		const lower = word.toLowerCase();
		const show = ERROR_WORDS.has(lower) || /^[a-z]+(?:_[a-z0-9]+){1,5}$/.test(word) ? lower : "·";
		if (show !== "·" || kept.at(-1) !== "·") kept.push(show);
	}
	return ["provider error", status ? `status ${status}` : "", `${message.length} characters`, kept.join(" ")].filter(Boolean).join("; ");
}

/** Restrict the body at the final payload seam, even if caller samplingParams add fields. */
export function chatGPTPayload(raw: unknown, selectedModelId: string, speed?: CodexSpeed): Record<string, unknown> {
	const payload = raw as Record<string, unknown>;
	const out: Record<string, unknown> = { model: selectedModelId, store: false, stream: true };
	if (speed !== undefined) out.service_tier = speed === "fast" ? "priority" : "ultrafast";
	for (const key of ["instructions", "reasoning", "include", "text", "tool_choice", "parallel_tool_calls", "prompt_cache_key"]) {
		if (payload[key] !== undefined) out[key] = payload[key];
	}
	if (!Array.isArray(payload.input)) throw new Error("ChatGPT requires stateless input history");
	out.input = payload.input.map((item) => item?.role === "system" ? { ...item, role: "developer" } : item);
	if (Array.isArray(payload.tools) && payload.tools.length) {
		if (payload.tools.some((tool) => tool.type !== "function" && tool.type !== "custom")) throw new Error("Unsupported ChatGPT tool capability");
		out.tools = [{ type: "namespace", name: "learnharness", description: "LearnHarness local learning tools", tools: payload.tools }];
	}
	return out;
}

/** Bound base64 image data (not the whole request) to a contiguous newest-first suffix.
 * Once an image does not fit, omit it and all older images, without altering saved history. */
export function trimChatGPTImagesToBudget(messages: Message[], maxBytes: number = CHATGPT_IMAGE_BYTE_BUDGET): Message[] {
	let usedBytes = 0;
	let budgetExceeded = false;
	let anyChanged = false;
	const out = messages.slice();
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		if ((msg.role !== "user" && msg.role !== "toolResult") || !Array.isArray(msg.content)) continue;
		let msgChanged = false;
		const nextContent = msg.content.slice();
		for (let j = msg.content.length - 1; j >= 0; j--) {
			const block = msg.content[j]!;
			if (block.type !== "image") continue;
			const bytes = Buffer.byteLength(block.data, "utf8");
			if (!budgetExceeded && usedBytes + bytes <= maxBytes) {
				usedBytes += bytes;
				continue;
			}
			budgetExceeded = true;
			msgChanged = true;
			nextContent[j] = { type: "text", text: OMITTED_IMAGE_NOTE };
		}
		if (msgChanged) {
			anyChanged = true;
			out[i] = { ...msg, content: nextContent };
		}
	}
	return anyChanged ? out : messages;
}

/** Only ChatGPT history is translated. Mixed API-key history keeps its actual identity. */
export function chatGPTHistory(context: TranscriptContext, logicalModel: Model<Api>): TranscriptContext {
	// Apply Pi's normal foreign-model signature treatment BEFORE the alias
	// becomes openai, or real API-key turns could look like subscription turns.
	const messages = trimChatGPTImagesToBudget(transformMessages(context.messages, logicalModel))
		.map((m) => m.role === "assistant" && m.provider === "chatgpt" ? { ...m, provider: "openai" } : m);
	return { ...context, messages };
}
function empty(model: Model<Api>): AssistantMessage {
	return { role: "assistant", api: model.api, provider: "chatgpt", model: model.id, content: [], stopReason: "error", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
export function chatGPTStream(background: () => boolean, lifecycle?: ChatGPTDispatchLifecycle, speed?: CodexSpeed): StreamFunction<Api, SimpleStreamOptions> {
	return (logicalModel, context, options) => {
		const output = new AssistantMessageEventStream();
		const purpose = background();
		const { controller, release } = chatGPTAbortController(purpose);
		const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
		void (async () => {
			let partial = empty(logicalModel);
			let completed = false;
			let failure = "";
			let scope: AdmissionScope | undefined;
			let committed = false;
			let terminal = false;
			let fromProvider = false;
			const check = () => { if (signal.aborted || !scope || !chatGPTScopeCurrent(scope)) throw new Error("cancelled or catalog authority changed"); };
			try {
				if (logicalModel.provider !== "chatgpt") throw new Error("ChatGPT account catalog has no selected model");
				const foregroundSpeed = purpose ? undefined : speed;
				if (foregroundSpeed && !codexSpeedsFor(logicalModel).includes(foregroundSpeed)) throw new Error("Unsupported service_tier");
				if (Object.keys(options?.headers ?? {}).some((key) => key.toLowerCase() === "authorization")) throw new Error("Authorization override is forbidden");
				scope = chatGPTScope(logicalModel.id);
				lifecycle?.captured(scope);
				const credentials = await chatGPTLease(scope, purpose);
				check();
				// NEVER dispatch through Models under openai: that would expose ambient API-key fallback.
				const transport: Model<"openai-responses"> = { ...logicalModel, api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1", headers: undefined, samplingParams: undefined, compat: { ...logicalModel.compat, supportsDeveloperRole: true } };
				const delegate = options?.fetch ?? globalThis.fetch;
				const source = streamSimple(transport, chatGPTHistory(context, logicalModel), {
					...options,
					apiKey: credentials.accessToken,
					signal,
					maxRetries: 0,
					headers: { "OpenAI-Beta": null, ...options?.headers },
					fetch: (input, init) => {
						check();
						if (committed) throw new Error("ChatGPT does not retry admitted requests");
						lifecycle?.beforeDispatch(scope!);
						committed = true;
						return delegate(input, init);
					},
					onPayload: async (raw, model) => {
						const replacement = await options?.onPayload?.(raw, model);
						const payload = chatGPTPayload(replacement === undefined ? raw : replacement, logicalModel.id, foregroundSpeed);
						check();
						capturePreparedBackgroundPayload(payload, logicalModel);
						return payload;
					},
					onProviderStreamEvent: async (raw, model) => {
						const event = raw as { type?: string; code?: string; error?: { code?: string }; response?: { error?: { code?: string }; status?: string } };
						if (event.type === "response.completed" && event.response?.status === "completed" && !event.response?.error) completed = true;
						if (["response.incomplete", "response.failed", "error"].includes(event.type ?? "") || event.response?.error) failure = event.code || event.error?.code || event.response?.error?.code || "incomplete terminal response";
						await options?.onProviderStreamEvent?.(raw, model);
					},
				});
				for await (const event of source) {
					const message = "partial" in event ? event.partial : event.type === "done" ? event.message : event.error;
					// Copy the message, not its tool/reasoning blocks: IDs/signatures remain byte-for-byte intact.
					partial = { ...message, provider: "chatgpt" };
					if (event.type === "done") {
						if (!completed || failure) { fromProvider = true; throw new Error(failure || "missing terminal response.completed"); }
						terminal = true;
						output.push({ ...event, message: partial });
					} else if (event.type === "error") {
						fromProvider = true;
						throw new Error(failure || event.error.errorMessage || "ChatGPT stream error");
					} else output.push({ ...event, partial });
				}
			} catch (err) {
				if (terminal) return;
				if (!committed) lifecycle?.noDispatch(await chatGPTDenial(scope, controller, options?.signal?.aborted === true, purpose));
				const raw = err instanceof Error ? err.message : "";
				const shown = chatGPTStreamError(raw);
				// A recognised cause is named in what the learner reads. An unrecognised one was
				// written nowhere, so a failing background job could not be diagnosed.
				if (!signal.aborted && shown === UNRECOGNISED) console.error(`[chatgpt] ${purpose ? "background" : "chat"} request for ${logicalModel.id} failed, cause not recognised: ${chatGPTFailureForLog(raw, fromProvider)}`);
				partial = { ...partial, stopReason: signal.aborted ? "aborted" : "error", errorMessage: shown };
				output.push({ type: "error", reason: partial.stopReason as "error" | "aborted", error: partial });
			} finally { release(); output.end(); }
		})();
		return output;
	};
}
