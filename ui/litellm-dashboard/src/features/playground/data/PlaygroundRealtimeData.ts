import { sessionSignal } from "../../gateway/data/SessionScope";
import type { PlaygroundAuth } from "../support/PlaygroundModels";
import { asRecord } from "../logic/PlaygroundValueLogic";
import { inferenceUrl } from "./PlaygroundTransportData";

interface RealtimeEvents {
	opened(): void;
	closed(error: boolean): void;
	frame(data: Record<string, unknown>): void;
}

/** A channel belongs to exactly one model, credential and dashboard session. */
export function openRealtime(model: string, base: string | undefined, auth: PlaygroundAuth, events: RealtimeEvents) {
	const owner = sessionSignal();
	const url = new URL(inferenceUrl("/v1/realtime", base));
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("model", model);
	const socket = new WebSocket(
		url.href,
		auth.kind === "virtual-key" ? ["realtime", "openai-insecure-api-key." + auth.apiKey] : ["realtime"],
	);
	let closed = false;
	function close(error = false) {
		if (closed) return;
		closed = true;
		owner.removeEventListener("abort", disconnect);
		socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
		if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close();
		events.closed(error);
	}
	function disconnect() {
		close();
	}
	owner.addEventListener("abort", disconnect, { once: true });
	socket.onclose = disconnect;
	socket.onerror = () => close(true);
	socket.onopen = () => {
		if (!closed) events.opened();
	};
	socket.onmessage = async (event) => {
		try {
			const raw =
				event.data instanceof Blob
					? await event.data.text()
					: event.data instanceof ArrayBuffer
						? new TextDecoder().decode(event.data)
						: event.data;
			if (closed || typeof raw !== "string") return;
			const data = asRecord(JSON.parse(raw));
			if (data) events.frame(data);
		} catch {
			/* Unsupported server frames do not disturb the session. */
		}
	};
	function write(value: unknown) {
		if (closed || socket.readyState !== WebSocket.OPEN) return;
		socket.send(JSON.stringify(value));
	}
	function configure(voice: string, recording = false) {
		write({
			type: "session.update",
			session: {
				modalities: ["text", "audio"],
				voice,
				input_audio_format: "pcm16",
				output_audio_format: "pcm16",
				input_audio_transcription: { model: "gpt-4o-mini-transcribe" },
				turn_detection: recording ? { type: "server_vad" } : null,
			},
		});
	}
	function text(content: string) {
		write({
			type: "conversation.item.create",
			item: { type: "message", role: "user", content: [{ type: "input_text", text: content }] },
		});
		write({ type: "response.create" });
	}
	function audio(value: string) {
		write({ type: "input_audio_buffer.append", audio: value });
	}
	return { configure, text, audio, disconnect };
}
