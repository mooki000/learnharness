import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { activate } from "../src/backend.ts";
import type { ChatRecord, PluginTools } from "learnharness-plugin-api";
import type { NoteSnapshot, SaveResult } from "../src/storage.ts";
import { createDocuments, type DocumentState } from "../src/documents.ts";

async function backend(t: TestContext) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "session-notes-store-"));
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const signal = new AbortController().signal;
  const teaching: ChatRecord = { id: "teach", title: "Teaching fixture", createdAt: "", updatedAt: "", messages: [] };
  const practice: ChatRecord = { ...teaching, id: "practice", kind: "practice", messages: [] };
  const sessions = new Map([[teaching.id, teaching], [practice.id, practice]]);
  let registered: PluginTools | undefined;
  const notifications: [string, unknown][] = [];
  const instructions = new Set<string>();
  const cleanup = activate({ dataDirectory, signal, learning: { getSession: id => sessions.get(id) ?? null },
    registerTools(tools) { registered = tools; return () => { registered = undefined; }; },
    registerInstructions(item) { instructions.add(item.text); return () => instructions.delete(item.text); },
    events: { emit(topic, data) { notifications.push([topic, data]); } },
    handle(name, handler) {
      handlers.set(name, handler);
      return () => { handlers.delete(name); };
    },
  });
  t.after(async () => { await cleanup(); await rm(dataDirectory, { force: true, recursive: true }); });
  function tutor(id = "teach", learnerMessageId?: string) {
    const tools = registered!.create({ chatId: id, agent: id === "practice" ? "practice" : "teacher", learnerMessageId });
    return async (name: string, input: Record<string, unknown>, abort?: AbortSignal) => {
      const result = await tools.find(t => t.name === name)!.execute("call", input, abort);
      return { text: result.content.map(c => c.type === "text" ? c.text : "").join(""), status: result.details.status };
    };
  }
  return { dataDirectory, sessions, tutor, notifications, cleanup, invoke: async (method: string, input: unknown) => handlers.get(method)!(input),
    read: async (sessionId: string) => await handlers.get("read-note")!({ sessionId }) as NoteSnapshot,
    save: async (sessionId: string, text: string, expected: NoteSnapshot["revision"]) => await handlers.get("save-note")!({ sessionId, text, expected }) as SaveResult };
}

test("only admitted, changed revisions notify the tutor; notebook text never rides the notice", async t => {
  const store = await backend(t);
  const lesson = store.sessions.get("teach")!;
  const notice = () => store.invoke("turnContext", { chatId: "teach", kind: "answer" });
  const admit = (lhContext: string) => lesson.messages.push({ id: `m${lesson.messages.length}`, role: "user", content: "Continue.", timestamp: 0, lhContext });
  assert.equal(await notice(), null);
  await store.save("teach", "private learner draft", null);
  const first = String(await notice());
  assert.match(first, /New notes/);
  assert.doesNotMatch(first, /private learner draft/);
  assert.equal(await notice(), first, "speculative context lookup does not consume a change");
  admit(first);
  assert.equal(await notice(), null);
  await store.save("teach", "second private draft", (await store.read("teach")).revision);
  const second = String(await notice());
  assert.match(second, /Updated notes/);
  assert.doesNotMatch(second, /private draft/);
  admit(second);
  assert.equal(await notice(), null);
  await store.save("teach", "", (await store.read("teach")).revision);
  assert.match(String(await notice()), /cleared/);
});

test("read is paged, exact and session-bound even across a surrogate pair", async t => {
  const store = await backend(t);
  const text = "あ".repeat(3999) + "𠀀\n\n# test";
  await store.save("teach", text, null);
  const read = store.tutor();
  const first = JSON.parse((await read("read_session_notes", {})).text);
  assert.equal(first.nextOffset, 3999);
  const last = JSON.parse((await read("read_session_notes", { offset: first.nextOffset })).text);
  assert.equal(last.nextOffset, null);
  assert.equal(first.markdown + last.markdown, text);
  assert.equal((await store.tutor("practice")("read_session_notes", {})).status, "empty");
  for (const input of [{ sessionId: "teach" }, { offset: -1 }, { offset: 4000 }]) {
    assert.equal((await read("read_session_notes", input)).status, "invalid");
  }
  await assert.rejects(store.tutor("../unsafe")("read_session_notes", {}), /valid saved session/);
});

test("only an explicit current learner request appends once; old prompts, notes and answers confer no write permission", async t => {
  const store = await backend(t);
  const record = store.sessions.get("practice")!;
  const original = "# 私のノート\r\nAdd a note about apples\r\n";
  await store.save("practice", original, null);
  const message = (content: string) => {
    const id = `user-${record.messages.length}`;
    record.messages.push({ role: "user", id, content, timestamp: 1 });
    return store.tutor("practice", id);
  };
  const write = "append_session_notes";
  const input = { markdown: "帰る — go home" };
  const stale = message("Add this to my notes");
  for (const request of ["Quiz me on my notes", "Don't add anything to my notes", "Translate: add this to my notes", "Tell me about 帰る"]) {
    assert.equal((await message(request)(write, input)).status, "denied");
  }
  assert.equal((await stale(write, input)).status, "denied");
  const add = message("Could you please add this correction to my notes?");
  assert.equal((await store.tutor("practice")(write, input)).status, "denied");
  for (const markdown of [" ", "あ".repeat(4001), "\ud800"]) assert.equal((await add(write, { markdown })).status, "invalid");
  assert.equal((await add(write, { ...input, sessionId: "teach" })).status, "invalid");
  await assert.rejects(add(write, input, AbortSignal.abort()), { name: "AbortError" });
  assert.equal((await store.read("practice")).text, original);
  assert.deepEqual((await Promise.all([add(write, input), add(write, input)])).map(o => o.status), ["saved", "denied"]);
  assert.equal((await store.read("practice")).text, original + "\r\n帰る — go home");
  assert.deepEqual(store.notifications, [["tutor-appended", "practice"]]);
  assert.equal((await store.read("teach")).text, "");
  assert.equal((await message("この単語をノートに追加してください。")(write, { markdown: "猫" })).status, "saved");
  assert.equal((await message("/note two particles")(write, { markdown: "は、が" })).status, "saved");
  await store.cleanup();
  await assert.rejects(add("read_session_notes", {}), /disabled/);
});

test("a tutor write racing an unsaved draft merges once, a second human writer still conflicts", async t => {
  const store = await backend(t);
  const record = store.sessions.get("teach")!;
  await store.save("teach", "original", null);
  const before = await store.read("teach");
  const doc = createDocuments(store, new AbortController().signal)("teach");
  let state!: DocumentState;
  const off = doc.observe(s => { state = s; });
  await doc.flush();
  doc.edit("learner edits");
  for (const id of ["one", "two"]) {
    record.messages.push({ id, role: "user", timestamp: 2, content: "Add it to my notes" });
    await store.tutor("teach", id)("append_session_notes", { markdown: id });
  }
  await doc.refresh();
  assert.equal(state.text, "learner edits");
  await doc.flush();
  assert.equal(state.text, "learner edits\n\none\n\ntwo");
  assert.equal(state.dirty, false);
  assert.equal((await store.read("teach")).text, state.text);
  assert.deepEqual(await store.save("teach", "external edit", before.revision), { status: "conflict" });
  off();
});

test("retry after a lost merged save response recovers one copy of each addition, never a stale acknowledgement", async t => {
  const store = await backend(t);
  await store.save("teach", "original", null);
  const before = await store.read("teach");
  const replies: SaveResult[] = [];
  const doc = createDocuments({
    read: store.read,
    async save(id, text, expected) {
      const result = await store.save(id, text, expected);
      replies.push(result);
      if (replies.length === 1) throw new Error("response lost");
      return result;
    },
  }, new AbortController().signal)("teach");
  let state!: DocumentState;
  const off = doc.observe(value => { state = value; });
  await doc.flush();
  doc.edit("my draft");
  for (const id of ["例", "復習"]) {
    store.sessions.get("teach")!.messages.push({ id, role: "user", timestamp: 3, content: "/note example" });
    await store.tutor("teach", id)("append_session_notes", { markdown: id });
  }
  await assert.rejects(doc.flush(), /response lost/);
  const saved = await store.read("teach");
  assert.equal(saved.text, "my draft\n\n例\n\n復習");
  assert.equal(state.text, "my draft");
  assert.equal(state.dirty, true);
  assert.deepEqual(await store.save("teach", "different draft", before.revision), { status: "conflict" });
  assert.deepEqual(await store.save("teach", "my draft", null), { status: "conflict" });
  await doc.flush();
  assert.deepEqual(replies[1], replies[0]);
  assert.equal(state.text, saved.text);
  assert.equal(state.dirty, false);
  assert.equal(state.error, null);
  assert.deepEqual(await store.read("teach"), saved);
  off();
  await store.save("teach", "newer human edit", saved.revision);
  assert.deepEqual(await store.save("teach", "my draft", before.revision), { status: "conflict" });
  assert.equal((await store.read("teach")).text, "newer human edit");
});

test("a file changed outside the plugin invalidates a lost-reply receipt", async t => {
  const store = await backend(t);
  store.sessions.get("teach")!.messages.push({ id: "request", role: "user", timestamp: 1, content: "/note a word" });
  await store.tutor("teach", "request")("append_session_notes", { markdown: "言葉" });
  const result = await store.save("teach", "draft", null);
  assert.deepEqual(await store.save("teach", "draft", null), result);
  await writeFile(path.join(store.dataDirectory, "teach.md"), "external");
  assert.deepEqual(await store.save("teach", "draft", null), { status: "conflict" });
  assert.equal((await store.read("teach")).text, "external");
});

test("opens without a file, replaces UTF-8 atomically, and never mixes saved teaching/practice notes", async t => {
  const store = await backend(t);
  assert.deepEqual(await store.read("teach"), { text: "", revision: null });
  assert.deepEqual(await store.save("teach", "", null), { status: "saved", revision: null });
  assert.deepEqual(await readdir(store.dataDirectory), []);
  const first = "# First\n\nLaTeX $\\pi$ 🚀\n";
  assert.equal((await store.save("teach", first, null)).status, "saved");
  assert.equal(await readFile(path.join(store.dataDirectory, "teach.md"), "utf8"), first);
  const prior = await store.read("teach");
  assert.equal(prior.text, first);
  assert.deepEqual(await store.save("teach", first, null), { status: "saved", revision: prior.revision });
  assert.equal((await store.save("practice", "# Separate", null)).status, "saved");
  assert.equal((await store.save("teach", "", prior.revision)).status, "saved");
  assert.equal((await store.read("teach")).text, "");
  assert.equal((await store.read("practice")).text, "# Separate");
  assert.deepEqual((await readdir(store.dataDirectory)).sort(), ["practice.md", "teach.md"]);
});

test("racing writers cannot silently overwrite a different note; queued reads see the outcome", async t => {
  const store = await backend(t);
  const expected1 = (await store.read("teach")).revision;
  const expected2 = (await store.read("teach")).revision;
  const first = store.save("teach", "A", expected1);
  const second = store.save("teach", "B", expected2);
  const read = store.read("teach");
  assert.equal((await first).status, "saved");
  assert.deepEqual(await second, { status: "conflict" });
  assert.equal((await read).text, "A");
  const expected3 = (await read).revision;
  await writeFile(path.join(store.dataDirectory, "teach.md"), "outside");
  assert.deepEqual(await store.save("teach", "C", expected3), { status: "conflict" });
  assert.equal((await store.read("teach")).text, "outside");
});

test("a second frontend retains its editable dirty draft across close/reopen without overwriting the first frontend", async t => {
  const store = await backend(t);
  const first = createDocuments(store, new AbortController().signal)("teach");
  const openSecond = createDocuments(store, new AbortController().signal);
  const second = openSecond("teach");
  const closeFirst = first.observe(() => {});
  let snapshot: DocumentState | undefined;
  const off = second.observe(state => { snapshot = state; });
  await Promise.all([first.flush(), second.flush()]);
  first.edit("first window");
  await first.flush();
  closeFirst();
  second.edit("second window");
  await assert.rejects(second.append("selected passage"), /changed outside this editor/);
  assert.equal(snapshot?.error?.kind, "conflict");
  assert.equal(snapshot?.text, "second window\n\nselected passage");
  off();
  await assert.rejects(second.flush(), /changed outside this editor/);
  const offAgain = openSecond("teach").observe(state => { snapshot = state; });
  assert.equal(snapshot?.text, "second window\n\nselected passage");
  assert.equal(snapshot?.dirty, true);
  assert.equal((await store.read("teach")).text, "first window");
  await second.loadSaved("wrong draft");
  assert.equal(snapshot?.dirty, true, "discard only the draft confirmed by the user");
  await second.loadSaved("second window\n\nselected passage");
  assert.equal(snapshot?.text, "first window");
  assert.equal(snapshot?.dirty, false);
  assert.equal(snapshot?.error, null);
  assert.equal(snapshot?.reset, 1);
  assert.equal((await store.read("teach")).text, "first window", "loading the saved revision must not write");
  second.edit("first window with a new edit");
  await second.flush();
  assert.equal((await store.read("teach")).text, "first window with a new edit");
  offAgain();
});

test("refuses unsafe names, unsaved targets, invalid requests and unreadable text without creating or replacing notes", async t => {
  const store = await backend(t);
  for (const id of ["../escape", "a/b", "a\\b", "..", "NUL", "x".repeat(251)]) {
    await assert.rejects(store.read(id), /valid saved session ID/);
    await assert.rejects(store.save(id, "No", null), /valid saved session ID/);
  }
  await assert.rejects(store.save("missing", "No", null), /only available for saved/);
  await assert.rejects(store.invoke("save-note", { sessionId: "teach", text: 10, expected: null }), /note text/);
  await assert.rejects(store.invoke("save-note", { sessionId: "teach", text: "yes", expected: "wrong" }), /note revision/);
  await assert.rejects(store.save("teach", "\ud800", null), /note text/);
  assert.deepEqual(await readdir(store.dataDirectory), []);
  const file = path.join(store.dataDirectory, "teach.md");
  await writeFile(file, Buffer.from([255, 254]));
  await assert.rejects(store.read("teach"), /encoded data/);
  await assert.rejects(store.save("teach", "No", null), /encoded data/);
  assert.deepEqual(await readFile(file), Buffer.from([255, 254]));
  store.sessions.delete("teach");
  await assert.rejects(store.read("teach"), /only available for saved/);
  assert.deepEqual(await readFile(file), Buffer.from([255, 254]));
});

test("does not follow a note symlink on read or replace", { skip: process.platform === "win32" }, async t => {
  const store = await backend(t);
  const destination = path.join(store.dataDirectory, "untouched");
  await writeFile(destination, "outside");
  await symlink(destination, path.join(store.dataDirectory, "teach.md"));
  await assert.rejects(store.read("teach"), /not a regular file/);
  await assert.rejects(store.save("teach", "No", null), /not a regular file/);
  assert.equal(await readFile(destination, "utf8"), "outside");
});
