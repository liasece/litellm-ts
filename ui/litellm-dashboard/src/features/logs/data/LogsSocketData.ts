import { watchLogChannel } from "./LogChannel";
import { getApiBaseUrl } from "../../platform/support/ApiEnvironmentSupport";

export interface LogsSocketCallbacks {
	open: () => void;
	frame: (payload: Record<string, unknown>) => void;
	close: () => void;
}
export function openLogsSocket(callbacks: LogsSocketCallbacks): () => void {
	const url = new URL(getApiBaseUrl() + "/spend/logs/ui/live", window.location.origin);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return watchLogChannel(url, callbacks);
}
