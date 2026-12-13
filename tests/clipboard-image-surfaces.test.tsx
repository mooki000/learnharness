import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PracticeDock } from "../components/practice-dock.tsx";
import { QuestionDock } from "../components/question-dock.tsx";

// Only native, submission-capable fields accept pasted images. A surface that
// would drop them (no preparation path, or a plugin-owned editor) must not
// collect attachments the learner believes will be sent.
const gif = () => new File([Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")], "pasted.gif", { type: "image/gif" });

async function mounted(render: () => React.ReactNode, run: (host: HTMLElement, paste: (text?: string) => Promise<void>) => Promise<void>) {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({ React, window: dom.window, document: dom.document, Node: dom.window.Node, HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true })) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: value });
	}
	const host = document.getElementById("root")!;
	const root = createRoot(host);
	try {
		await act(async () => root.render(render()));
		await run(host, async (text = "") => {
			const file = gif();
			const event = new dom.window.Event("paste", { bubbles: true, cancelable: true });
			Object.defineProperty(event, "clipboardData", { value: { files: [file], items: [{ kind: "file", type: file.type, getAsFile: () => file }], getData: (type: string) => type === "text/plain" ? text : "" } });
			await act(async () => { host.querySelector("[data-file-path-input]")!.dispatchEvent(event); });
		});
	} finally {
		await act(async () => root.unmount());
		for (const [key, descriptor] of previous) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as Record<string, unknown>)[key];
	}
}

test("a plugin-owned practice editor submits through its own preparation without clipboard captures", async () => {
	const captures: unknown[] = [];
	let nativePrepared = 0;
	await mounted(() => <PracticeDock problemCallId="problem" input={{ statement: "Work it out" }} expanded onExpand={() => {}} onSubmit={() => assert.fail("prepare")}
		onPrepareSubmission={() => { nativePrepared++; }}
		customInput={{ editor: null, thinking: "plugin text", onThinkingChange() {}, ready: true, prepare: (_capture, _accepted, files) => { captures.push(files); } }} />,
	async (host, paste) => {
		await paste();
		assert.equal(host.querySelectorAll('[data-testid="pending-images"]').length, 0);
		await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="practice-send"]')!.click());
		assert.deepEqual(captures, [undefined]);
		assert.equal(nativePrepared, 0);
	});
});

const withoutPreparation: [string, () => React.ReactNode, string][] = [
	["practice", () => <PracticeDock problemCallId="problem" input={{ statement: "Work it out" }} expanded onExpand={() => {}} onSubmit={() => assert.fail("empty")} />, '[data-testid="practice-send"]'],
	["answer", () => <QuestionDock toolName="recall" toolCallId="recall" input={{ question: "Derive it", correctAnswer: "Proof" }} expanded dictationClaim={false} onExpand={() => {}} onSubmit={() => assert.fail("empty")} />, 'button[type="submit"]'],
];
for (const [name, render, submit] of withoutPreparation) test(`the ${name} field without a native preparation path does not collect pasted images`, async () => {
	await mounted(render, async (host, paste) => {
		await paste();
		assert.equal(host.querySelectorAll('[data-testid="pending-images"]').length, 0);
		assert.equal(host.querySelector<HTMLButtonElement>(submit)!.disabled, true);
	});
});
