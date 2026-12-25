import { sessionSignal } from "../../gateway/data/SessionScope";
export interface LogDetailsSocketCallbacks {
	open: () => void;
	frame: (frame: Record<string, unknown>) => void;
	close: () => void;
}
export function watchLogChannel(url: URL, callbacks: LogDetailsSocketCallbacks) {
	const scope = sessionSignal();
	const socket = new WebSocket(url.toString(), ["litellm-log-stream"]);
	let disposed = false;
	socket.onopen = () => {
		if (!disposed) callbacks.open();
	};
	socket.onmessage = (event: MessageEvent<string>) => {
		if (disposed) return;
		try {
			const value: unknown = JSON.parse(event.data);
			if (value !== null && typeof value === "object" && !Array.isArray(value)) callbacks.frame(value as Record<string, unknown>);
		} catch {
			/* Keep the current complete payload when a malformed frame arrives. */
		}
	};
	function disconnect() {
		if (disposed) return;
		dispose();
		callbacks.close();
	}
	socket.onerror = socket.onclose = disconnect;
	scope.addEventListener("abort", dispose, { once: true });
	function dispose() {
		if (disposed) return;
		scope.removeEventListener("abort", dispose);
		disposed = true;
		socket.onopen = null;
		socket.onmessage = null;
		socket.onclose = null;
		socket.onerror = null;
		if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close(1000, "client closed");
	}
	return dispose;
}
