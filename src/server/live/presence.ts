/** Which lessons have a call open, and in which an answer is being handed in. Its own module,
 * because the lesson's turns ask and the call itself runs lesson turns. On globalThis like
 * the other registries: dev bundles the server more than once. */
const KEY = Symbol.for("lh.live.presence");
const presence = () => ((globalThis as typeof globalThis & { [KEY]?: { calls: Set<string>; answers: Map<string, number> } })[KEY] ??= { calls: new Set(), answers: new Map() });

export const onCall = (chatId: string) => presence().calls.has(chatId);
export function setOnCall(chatId: string, active: boolean) {
	if (active) presence().calls.add(chatId);
	else presence().calls.delete(chatId);
}

/** The learner has submitted the open card and it is not in the lesson yet: it is no longer to be answered or set aside. */
export const answerOnItsWay = (chatId: string) => presence().answers.has(chatId);
export async function handingIn<T>(chatId: string, work: () => Promise<T>): Promise<T> {
	const { answers } = presence();
	answers.set(chatId, (answers.get(chatId) ?? 0) + 1);
	try { return await work(); }
	finally {
		const left = answers.get(chatId)! - 1;
		if (left) answers.set(chatId, left); else answers.delete(chatId);
	}
}
