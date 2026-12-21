import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { ChatRecord, PluginBackendContext } from "learnharness-plugin-api";
import { appendParagraph } from "./documents.ts";
import type { NoteSnapshot, SaveResult } from "./storage.ts";
import { registerTutor } from "./tutor.ts";

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const revisionOf = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");

function args(input: unknown, keys: readonly string[]): Record<string, unknown> & { sessionId: string } {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key)) ||
    !("sessionId" in input) || typeof input.sessionId !== "string" ||
    !/^[A-Za-z0-9_-]{1,250}$/.test(input.sessionId) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(input.sessionId)) {
    throw new Error("Expected a valid saved session ID.");
  }
  return input as Record<string, unknown> & { sessionId: string };
}

async function readFile(file: string): Promise<NoteSnapshot> {
  const unsafe = () => new Error("The note is not a regular file.");
  try {
    if (!(await lstat(file)).isFile()) throw unsafe();
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw unsafe();
      const bytes = await handle.readFile();
      // Refuse broken UTF-8 rather than letting an edit replace unreadable bytes.
      return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), revision: revisionOf(bytes) };
    } finally { await handle.close(); }
  } catch (error) {
    if (!missing(error)) throw error;
    return { text: "", revision: null };
  }
}

type Context = Pick<PluginBackendContext, "dataDirectory" | "signal" | "handle" | "registerInstructions" | "registerTools"> & {
  learning: Pick<PluginBackendContext["learning"], "getSession">;
  events: Pick<PluginBackendContext["events"], "emit">;
};

export function activate(ctx: Context): () => Promise<void> {
  let disposed = false;
  const pending = new Map<string, Promise<unknown>>();
  function requireActive() {
    if (disposed || ctx.signal.aborted) throw new Error("Session Notes is disabled.");
  }
  // Only known, uninterrupted tutor appends can be merged into a stale
  // editor save. A restart, another editor or an external edit fails closed.
  const additions: { id: string; before: string | null; after: string; text: string }[] = [];
  // A merged save changes the editor's text as well as its revision. If
  // the response is lost, an exact retry needs those same additions back.
  const receipts = new Map<string, { expected: string | null; submitted: string; revision: string; additions: string[] }>();
  function requireSession(id: string) {
    requireActive();
    const saved = ctx.learning.getSession(id);
    if (!saved || saved.id !== id || (saved.kind !== undefined && saved.kind !== "teach" && saved.kind !== "practice")) {
      throw new Error("Notes are only available for saved teaching and practice sessions.");
    }
    return saved;
  }
  function ordered<T>(sessionId: string, operation: (file: string, record: ChatRecord) => Promise<T>): Promise<T> {
    requireActive();
    args({ sessionId }, ["sessionId"]);
    const key = sessionId.toLowerCase(); // Serialize aliases even on case-insensitive file systems.
    const job = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(() =>
      operation(path.join(ctx.dataDirectory, `${sessionId}.md`), requireSession(sessionId)));
    pending.set(key, job);
    const forget = () => { if (pending.get(key) === job) pending.delete(key); };
    void job.then(forget, forget);
    return job;
  }
  async function commit(id: string, file: string, prior: NoteSnapshot, text: string, signal?: AbortSignal) {
    const bytes = Buffer.from(text);
    const temporary = path.join(ctx.dataDirectory, `.note-${randomUUID()}.tmp`);
    const stage = await open(temporary, "wx", 0o600);
    try {
      try { await stage.writeFile(bytes); } finally { await stage.close(); }
      if ((await readFile(file)).revision !== prior.revision) return { status: "conflict" as const };
      requireSession(id);
      signal?.throwIfAborted();
      await rename(temporary, file);
      receipts.delete(id);
    } finally { await rm(temporary, { force: true }); }
    return { status: "saved" as const, revision: revisionOf(bytes) };
  }
  const view = (id: string, signal?: AbortSignal) => ordered(id, async (file, record) => {
    signal?.throwIfAborted();
    const snapshot = await readFile(file);
    requireActive();
    signal?.throwIfAborted();
    return { snapshot, record };
  });
  const tutor = registerTutor(ctx, {
    view,
    append: (id, text, authorized, signal) => ordered(id, async (file, record) => {
      signal?.throwIfAborted();
      if (!authorized(record)) return "denied";
      const prior = await readFile(file);
      requireActive();
      signal?.throwIfAborted();
      const result = await commit(id, file, prior, appendParagraph(prior.text, text), signal);
      if (result.status === "conflict") return "conflict";
      additions.push({ id, before: prior.revision, after: result.revision, text });
      if (additions.length > 32) additions.shift();
      ctx.events.emit("tutor-appended", id);
      return "saved";
    }),
  });
  const read = ctx.handle("read-note", async input => (await view(args(input, ["sessionId"]).sessionId)).snapshot);
  const save = ctx.handle("save-note", input => {
    const { sessionId, text, expected } = args(input, ["sessionId", "text", "expected"]);
    if (typeof text !== "string" || /[\uD800-\uDFFF]/u.test(text) ||
      (expected !== null && (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)))) {
      throw new Error("Expected valid note text and a valid note revision.");
    }
    return ordered(sessionId, async (file): Promise<SaveResult> => {
      const prior = await readFile(file);
      requireActive();
      const receipt = receipts.get(sessionId);
      if (receipt && receipt.revision !== prior.revision) receipts.delete(sessionId);
      else if (receipt && receipt.expected === expected && receipt.submitted === revisionOf(Buffer.from(text))) {
        return { status: "saved", revision: receipt.revision, additions: [...receipt.additions] };
      }
      if (prior.text === text) return { status: "saved", revision: prior.revision };
      const merge: string[] = [];
      let revision = prior.revision;
      if (revision !== expected) {
        for (let i = additions.length - 1; i >= 0; i--) {
          const item = additions[i]!;
          if (item.id !== sessionId) continue;
          if (item.after !== revision) break;
          merge.unshift(item.text);
          revision = item.before;
          if (revision === expected) break;
        }
        if (revision !== expected) return { status: "conflict" };
      }
      requireActive();
      const result = await commit(sessionId, file, prior, merge.reduce(appendParagraph, text));
      if (result.status === "conflict") return result;
      for (let i = additions.length - 1; i >= 0; i--) if (additions[i]!.id === sessionId) additions.splice(i, 1);
      if (!merge.length) return result;
      if (receipts.size >= 32) receipts.delete(receipts.keys().next().value!);
      receipts.set(sessionId, { expected, submitted: revisionOf(Buffer.from(text)), revision: result.revision, additions: [...merge] });
      return { ...result, additions: merge };
    });
  });
  return async () => {
    if (disposed) return;
    disposed = true;
    tutor(); read(); save();
    await Promise.allSettled(pending.values());
  };
}
