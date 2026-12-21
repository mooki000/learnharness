/**
 * Tests for the settings STORE (settings-storage wave, 2026-09-19):
 * src/store/settings.ts — the record's fs adapter. Uses a fresh isolated
 * HOME/data/auth before importing any store or config; never touches the
 * repo's data or shares a recovery/store directory with another process.
 *
 * (The legacy default-settings.json fold and the chat-section facade died
 * with per-session models, owner 2026-09-28 — sessions own their model
 * from birth, stamped from the strong slot server-side.)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { after, afterEach, describe, it } from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-settings-store-"));
process.env.HOME = path.join(directory, "home");
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
// Load config and its consumers only after isolating the data and auth paths.
const { SETTINGS_FILE } = await import("../config.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { resolveSettings } = await import("../src/core/settings-resolution.ts");
const { parseAgentSettingsBody, parseCompactionSettingsBody, parseAppearanceSettingsBody } = await import("../src/server/settings-body.ts");

after(() => fs.rmSync(directory, { recursive: true, force: true }));

afterEach(() => {
	fs.rmSync(SETTINGS_FILE, { force: true });
});

describe("the settings store", () => {
	it("only explicit Live API opt-in survives a reload as billable; switching back keeps other Agent settings", () => {
		const siblings = { livePrompt: "Ask one question.", tools: { research: false } };
		assert.equal(resolveSettings(readSettings()).agent.liveProvider, "codex");
		writeSettings({ version: 1, agent: siblings });
		assert.equal(resolveSettings(readSettings()).agent.liveProvider, "codex");
		for (const liveProvider of ["openai", "codex"]) {
			const parsed = parseAgentSettingsBody({ ...siblings, liveProvider });
			assert.ok(parsed.ok);
			writeSettings({ version: 1, agent: parsed.settings });
			const record = readSettings();
			assert.deepEqual(record?.agent, { ...siblings, liveProvider });
			assert.equal(resolveSettings(record).agent.liveProvider, liveProvider);
		}
		for (const liveProvider of ["", " openai", "OPENAI", "endpoint", "gpt-live-1.2", null, true, 1, ["openai"], {}]) {
			const agent = { ...siblings, liveProvider };
			const parsed = parseAgentSettingsBody(agent);
			assert.ok(!parsed.ok);
			assert.match(parsed.error, /liveProvider.*codex.*openai/);
			fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, agent }));
			const record = readSettings();
			assert.deepEqual(record?.agent, siblings);
			assert.equal(resolveSettings(record).agent.liveProvider, "codex");
		}
	});

	it("persists worker concurrency, drops invalid disk values, and resets to 8 when unset", () => {
		writeSettings({ version: 1, agent: { workerRequestConcurrency: 29, tools: { research: false } } });
		assert.deepEqual(readSettings()?.agent, { workerRequestConcurrency: 29, tools: { research: false } });
		assert.equal(JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8")).agent.workerRequestConcurrency, 29);
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, agent: { workerRequestConcurrency: 1.5, tools: { research: false } } }));
		assert.deepEqual(readSettings()?.agent, { tools: { research: false } });
		assert.equal(resolveSettings(readSettings()).agent.workerRequestConcurrency, 8);
		writeSettings({ version: 1, agent: { tools: { research: false } } });
		assert.equal("workerRequestConcurrency" in JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8")).agent, false);
		assert.equal(resolveSettings(readSettings()).agent.workerRequestConcurrency, 8);
	});

	it("code ligatures persist in either state; omitted and invalid existing settings resolve OFF", () => {
		assert.equal(resolveSettings(readSettings()).appearance.codeLigatures, false);
		for (const codeLigatures of [true, false]) {
			const parsed = parseAppearanceSettingsBody({ codeLigatures, proseFontSize: 20 });
			assert.ok(parsed.ok);
			writeSettings({ version: 1, appearance: parsed.settings });
			assert.deepEqual(readSettings()?.appearance, { codeLigatures, proseFontSize: 20 });
			assert.equal(JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")).appearance.codeLigatures, codeLigatures);
			assert.equal(resolveSettings(readSettings()).appearance.codeLigatures, codeLigatures);
		}
		for (const appearance of [{ proseFontSize: 20 }, { proseFontSize: 20, codeLigatures: "true" }]) {
			fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, appearance }));
			assert.deepEqual(readSettings()?.appearance, { proseFontSize: 20 });
			assert.equal(resolveSettings(readSettings()).appearance.codeLigatures, false);
		}
	});

	it("agent activity is opt-in and persists independently of existing expansion choices", () => {
		const existing = { proseFontSize: 20, expandByDefault: { agentThinking: true, userThinking: false } };
		assert.equal(resolveSettings(readSettings()).appearance.showAgentActivity, false);
		for (const showAgentActivity of [undefined, true, false]) {
			const appearance = showAgentActivity === undefined ? existing : { ...existing, showAgentActivity };
			const parsed = parseAppearanceSettingsBody(appearance);
			assert.ok(parsed.ok);
			writeSettings({ version: 1, appearance: parsed.settings });
			const record = readSettings();
			assert.deepEqual(record?.appearance, appearance);
			assert.equal(resolveSettings(record).appearance.showAgentActivity, showAgentActivity ?? false);
		}
		for (const showAgentActivity of [1, "true", null]) {
			const appearance = { ...existing, showAgentActivity };
			assert.equal(parseAppearanceSettingsBody(appearance).ok, false);
			fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, appearance }));
			const record = readSettings();
			assert.deepEqual(record?.appearance, existing);
			assert.equal(resolveSettings(record).appearance.showAgentActivity, false);
		}
	});

	it("the top bar stays by default and auto-hide persists either state", () => {
		assert.equal(resolveSettings(readSettings()).appearance.autoHideTopBar, false);
		for (const autoHideTopBar of [true, false]) {
			const parsed = parseAppearanceSettingsBody({ autoHideTopBar });
			assert.ok(parsed.ok);
			writeSettings({ version: 1, appearance: parsed.settings });
			assert.equal(resolveSettings(readSettings()).appearance.autoHideTopBar, autoHideTopBar);
		}
		assert.equal(parseAppearanceSettingsBody({ autoHideTopBar: 1 }).ok, false);
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, appearance: { autoHideTopBar: "yes" } }));
		assert.equal(resolveSettings(readSettings()).appearance.autoHideTopBar, false);
	});

	it("the bottom bar stays by default and auto-hide persists either state", () => {
		assert.equal(resolveSettings(readSettings()).appearance.autoHideStatsBar, false);
		for (const autoHideStatsBar of [true, false]) {
			const parsed = parseAppearanceSettingsBody({ autoHideStatsBar });
			assert.ok(parsed.ok);
			writeSettings({ version: 1, appearance: parsed.settings });
			assert.equal(resolveSettings(readSettings()).appearance.autoHideStatsBar, autoHideStatsBar);
		}
		assert.equal(parseAppearanceSettingsBody({ autoHideStatsBar: 1 }).ok, false);
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, appearance: { autoHideStatsBar: "yes" } }));
		assert.equal(resolveSettings(readSettings()).appearance.autoHideStatsBar, false);
	});

	it("compact session list is off by default and persists either checkbox state", () => {
		assert.equal(resolveSettings(readSettings()).appearance.compactSessionList, false);
		for (const compactSessionList of [true, false]) {
			const appearance = { compactSessionList, fontFamily: "Georgia" };
			const parsed = parseAppearanceSettingsBody(appearance);
			assert.ok(parsed.ok);
			writeSettings({ version: 1, appearance: parsed.settings });
			assert.deepEqual(readSettings()?.appearance, appearance);
			assert.equal(resolveSettings(readSettings()).appearance.compactSessionList, compactSessionList);
		}
		assert.equal(parseAppearanceSettingsBody({ compactSessionList: "true" }).ok, false);
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, appearance: { compactSessionList: "true" } }));
		assert.equal(resolveSettings(readSettings()).appearance.compactSessionList, false);
	});

	it("reads null on first boot (no record)", () => {
		fs.rmSync(SETTINGS_FILE, { force: true });
		assert.equal(readSettings(), null);
	});

	it("write→read round-trips through the sanitizer", () => {
		writeSettings({ version: 1, graph: { enabled: false } });
		const out = readSettings();
		assert.ok(out);
		assert.deepEqual(out.graph, { enabled: false });
	});

	it("reasoning estimation defaults off and explicit choices survive parsing, storage, and resolution", () => {
		assert.equal(resolveSettings(null).compaction.includeReasoning, false);
		writeSettings({ version: 1, compaction: { thresholdTokens: 120_000 } });
		assert.equal(resolveSettings(readSettings()).compaction.includeReasoning, false, "older records stay on the original estimator");
		for (const includeReasoning of [true, false]) {
			const parsed = parseCompactionSettingsBody({ thresholdTokens: 120_000, includeReasoning });
			assert.ok(parsed.ok);
			writeSettings({ version: 1, compaction: parsed.settings });
			assert.deepEqual(readSettings()?.compaction, { thresholdTokens: 120_000, includeReasoning });
			assert.equal(resolveSettings(readSettings()).compaction.includeReasoning, includeReasoning);
		}
		writeSettings({ version: 1, compaction: { thresholdTokens: 120_000, includeReasoning: "true" } });
		assert.deepEqual(readSettings()?.compaction, { thresholdTokens: 120_000 }, "invalid disk values are dropped");
		assert.equal(resolveSettings(readSettings()).compaction.includeReasoning, false);
	});

	it("a chat section on disk is IGNORED — the field died with per-session models (owner, 2026-09-28)", () => {
		fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
		// A fossil `chat` section (the old default-settings record) must not
		// resurrect through the sanitizer — the key is simply gone.
		fs.writeFileSync(
			SETTINGS_FILE,
			JSON.stringify({
				version: 1,
				chat: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" }, thinkingLevel: "low" },
				graph: { enabled: true },
			}),
			"utf-8",
		);
		const out = readSettings();
		assert.ok(out);
		assert.equal("chat" in out, false, "the chat section never surfaces");
		assert.deepEqual(out.graph, { enabled: true }); // siblings survive
	});

	it("corrupt settings.json → null (first-boot semantics), never throws", () => {
		fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
		fs.writeFileSync(SETTINGS_FILE, "{not json", "utf-8");
		assert.equal(readSettings(), null);
	});
});
