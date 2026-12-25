import { watchLogChannel, type LogDetailsSocketCallbacks as ChannelCallbacks } from "./LogChannel";
export type LogDetailsSocketCallbacks = ChannelCallbacks;
import { getApiBaseUrl } from "../../platform/support/ApiEnvironmentSupport";
export function openLogDetailsSocket(requestId: string, callbacks: LogDetailsSocketCallbacks): () => void {
	const url = new URL(getApiBaseUrl() + "/spend/logs/ui/stream", window.location.origin);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("request_id", requestId);
	return watchLogChannel(url, callbacks);
}
export type LogDetailsSocketFactory = typeof openLogDetailsSocket;
