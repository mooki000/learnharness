export type CodexSpeed = "fast" | "ultrafast";

// Codex and ChatGPT have separate catalogs. Only offer Codex models
// that advertise the priority service tier in `codex debug models`.
const CODEX_FAST: Readonly<Record<string, true>> = {
	"gpt-6.3-astra": true, "gpt-6.2-astra": true, "gpt-6.2-sol": true,
	"gpt-6.1-sol": true, "gpt-6.1-terra": true,
	"gpt-6-astra": true, "gpt-6-sol": true, "gpt-6-luna": true,
	"gpt-5.6-sol": true, "gpt-5.6-terra": true, "gpt-5.6-luna": true,
};
const TOP_SPEED: Readonly<Partial<Record<string, CodexSpeed>>> = {
	"gpt-6.2-astra": "ultrafast", "gpt-6.2-sol": "ultrafast",
	"gpt-6-astra": "ultrafast", "gpt-6.1-sol": "ultrafast",
	"gpt-6.1-terra": "fast", "gpt-6-sol": "fast", "gpt-6-luna": "fast",
};
const BOTH: readonly CodexSpeed[] = ["fast", "ultrafast"];
const FAST: readonly CodexSpeed[] = ["fast"];
const STANDARD_ONLY: readonly CodexSpeed[] = [];

/** Known model capabilities, not a claim about the signed-in plan's entitlements. */
export function codexSpeedsFor(model?: { provider: string; id: string }): readonly CodexSpeed[] {
	if (model?.provider === "openai-codex-subscription") return Object.hasOwn(CODEX_FAST, model.id) ? FAST : STANDARD_ONLY;
	if (model?.provider !== "chatgpt") return STANDARD_ONLY;
	const top = Object.hasOwn(TOP_SPEED, model.id) ? TOP_SPEED[model.id] : undefined;
	return top === "ultrafast" ? BOTH : top === "fast" ? FAST : STANDARD_ONLY;
}

export function isCodexSpeed(value: unknown): value is CodexSpeed {
	return value === "fast" || value === "ultrafast";
}
