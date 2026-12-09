/**
 * ARCHIVE FILES (FORK): the page images and text of a compaction that kept the old part of
 * a session as pages (core/archive.ts). One file per archive, beside the record, not in it:
 *
 *   <data dir>/chat-archives/<chat id>/<archive id>.json   (mode 0600, written atomically)
 *
 * The record keeps only a small reference (the marker's `details.archive`). A session's
 * archives are removed with the session (chats.ts deleteChat). A file that is missing or
 * cannot be read gives null: the caller degrades to the marker's own text.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export interface StoredFrame {
	/** Base64 PNG. */
	data: string;
	mimeType: "image/png";
	width: number;
	height: number;
	tokens: number;
}

export interface StoredArchive {
	version: 1;
	id: string;
	createdAt: string;
	frames: StoredFrame[];
	/** The archive as plain text: the same words the pages hold. */
	text: string;
}

const SAFE_NAME = /^[A-Za-z0-9_-]+$/;

function archiveDir(chatId: string): string {
	if (!SAFE_NAME.test(chatId)) throw new Error(`Invalid chat id: ${chatId}`);
	return path.join(/* turbopackIgnore: true */ PATHS.data, "chat-archives", chatId);
}

function archiveFile(chatId: string, id: string): string {
	if (!SAFE_NAME.test(id)) throw new Error(`Invalid archive id: ${id}`);
	return path.join(/* turbopackIgnore: true */ archiveDir(chatId), `${id}.json`);
}

export function newArchiveId(): string {
	return `arc_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}

// A turn reads the archive again each time, and it is tens of megabytes of base64. Archives never
// change once written, so the two newest read or written are kept.
const CACHE_SIZE = 2;
const cache = new Map<string, StoredArchive>();

function remember(chatId: string, archive: StoredArchive): void {
	const key = `${chatId}/${archive.id}`;
	cache.delete(key);
	cache.set(key, archive);
	for (const oldest of cache.keys()) {
		if (cache.size <= CACHE_SIZE) break;
		cache.delete(oldest);
	}
}

export function writeChatArchive(chatId: string, archive: StoredArchive): void {
	fs.mkdirSync(/* turbopackIgnore: true */ archiveDir(chatId), { recursive: true, mode: 0o700 });
	writeFileAtomicSync(archiveFile(chatId, archive.id), JSON.stringify(archive), { mode: 0o600 });
	remember(chatId, archive);
}

function isStoredArchive(value: unknown, id: string): value is StoredArchive {
	if (typeof value !== "object" || value === null) return false;
	const { version, id: storedId, frames, text }: Record<string, unknown> = { ...value };
	return version === 1 && storedId === id && typeof text === "string" && Array.isArray(frames) &&
		frames.every((frame) => typeof frame === "object" && frame !== null && "data" in frame && typeof frame.data === "string" && "mimeType" in frame && frame.mimeType === "image/png");
}

/** The stored archive, or null when it is missing, unreadable or not what the marker names. */
export function readChatArchive(chatId: string, id: string): StoredArchive | null {
	const key = `${chatId}/${id}`;
	const cached = cache.get(key);
	if (cached) return cached;
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ archiveFile(chatId, id), "utf-8"));
		if (!isStoredArchive(parsed, id)) return null;
		remember(chatId, parsed);
		return parsed;
	} catch {
		return null;
	}
}

/** Delete every archive of the chat except `keepId`: an older marker's pages are never read again. */
export function pruneChatArchives(chatId: string, keepId: string): void {
	const dir = archiveDir(chatId);
	let names: string[];
	try {
		names = fs.readdirSync(/* turbopackIgnore: true */ dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (name === `${keepId}.json`) continue;
		try {
			fs.unlinkSync(path.join(/* turbopackIgnore: true */ dir, name));
		} catch (error) {
			console.warn(`[chat ${chatId}] could not remove the old archive file ${name}:`, error);
		}
	}
	for (const key of [...cache.keys()]) if (key.startsWith(`${chatId}/`) && key !== `${chatId}/${keepId}`) cache.delete(key);
}

/** Delete all of a chat's archives (the session is being deleted). */
export function removeChatArchives(chatId: string): void {
	for (const key of [...cache.keys()]) if (key.startsWith(`${chatId}/`)) cache.delete(key);
	try {
		fs.rmSync(/* turbopackIgnore: true */ archiveDir(chatId), { recursive: true, force: true });
	} catch (error) {
		console.warn(`[chat ${chatId}] could not remove the session's archives:`, error);
	}
}
