/** Which lessons have a call open. Its own module, because the lesson's turns ask and the
 * call itself runs lesson turns. On globalThis like the other registries: dev bundles
 * the server more than once. */
const KEY = Symbol.for("lh.live.presence");
const calls = () => ((globalThis as typeof globalThis & { [KEY]?: Set<string> })[KEY] ??= new Set<string>());

export const onCall = (chatId: string) => calls().has(chatId);
export function setOnCall(chatId: string, active: boolean) {
	if (active) calls().add(chatId);
	else calls().delete(chatId);
}
