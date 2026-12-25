import { z } from "zod";
import { requestJson } from "../../gateway/data/Requests";
const keyList = z.object({ data: z.array(z.object({ id: z.string(), label: z.string() })) });
function keyPath(slug: string) {
	return "/subscriptions/" + encodeURIComponent(slug) + "/keys";
}
export function loadSubscriptionKeys(slug: string, signal: AbortSignal) {
	return requestJson(keyPath(slug), { signal }, (value) => keyList.parse(value));
}
export function saveSubscriptionKey(slug: string, id: string, label: string, secret: string, signal: AbortSignal) {
	return requestJson(
		keyPath(slug) + (id ? "/" + encodeURIComponent(id) : ""),
		{ method: id ? "PATCH" : "POST", signal, body: JSON.stringify({ label, api_key: secret || undefined }) },
		(value) => keyList.parse(value),
	);
}
