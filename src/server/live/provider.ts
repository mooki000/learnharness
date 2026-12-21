import { effectiveSettings } from "../stores.ts";
import { keyValue } from "../keys.ts";
import type { LiveEndpointConfig } from "./transport.ts";

interface LiveSources {
	getEndpoint: () => LiveEndpointConfig | undefined;
	getOpenAI?: () => { apiKey?: string } | undefined;
}

export function selectedOpenAI() {
	return effectiveSettings().agent.liveProvider === "openai" ? { apiKey: keyValue("OPENAI_API_KEY")?.trim() } : undefined;
}

/** Explicit endpoint overrides the preference. A missing key is not permission
 * to switch accounts; stale clients can't opt into a paid call by accident. */
export function liveRoute(sources: LiveSources) {
	const endpoint = sources.getEndpoint();
	if (endpoint) return { mode: "endpoint" as const, endpoint };
	const selected = sources.getOpenAI?.();
	return selected ? { mode: "openai" as const, openAIKey: selected.apiKey } : { mode: "codex" as const };
}

export function confirmLiveRoute(sources: LiveSources, requested: string | undefined, Refusal: new (status: number, code: string, message: string) => Error) {
	let route;
	try { route = liveRoute(sources); }
	catch { throw new Refusal(500, "invalid_endpoint", "Invalid Live Voice configuration."); }
	if (requested !== route.mode && (requested !== undefined || route.mode === "openai")) {
		throw new Refusal(409, "voice_changed", "The Live Voice provider changed. Refresh and start again.");
	}
	if (route.mode === "openai" && !route.openAIKey) {
		throw new Refusal(503, "not_connected", "GPT Live 1.2 needs an OpenAI API key in Providers.");
	}
	return route;
}
