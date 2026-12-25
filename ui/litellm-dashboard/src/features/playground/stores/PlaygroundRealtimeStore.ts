import { t } from "@/features/platform/i18n/Locale";
import { shallowReactive, watch } from "vue";
import type { PlaygroundAuth } from "../support/PlaygroundModels";
import { openRealtime } from "../data/PlaygroundRealtimeData";
import { createRealtimeAudio } from "../data/PlaygroundRealtimeAudioData";
import { asRecord, records, json } from "../logic/PlaygroundValueLogic";
export function createPlaygroundRealtimeStore(options: {
	auth: () => PlaygroundAuth;
	model: () => string;
	baseUrl: () => string | undefined;
	audio?: ReturnType<typeof createRealtimeAudio>;
}) {
	const state = shallowReactive({
			messages: [] as { role: "user" | "assistant" | "status"; content: string; id: string }[],
			input: "",
			connected: false,
			connecting: false,
			recording: false,
			voice: "alloy",
		}),
		audio = options.audio ?? createRealtimeAudio();
	let channel: ReturnType<typeof openRealtime> | undefined;
	let recordingEpoch = 0;
	let disposed = false;
	const stopWatching = watch(
		[
			options.model,
			options.baseUrl,
			() => options.auth().kind,
			() => {
				const auth = options.auth();
				return auth.kind === "virtual-key" ? auth.apiKey : null;
			},
		],
		disconnect,
		{ flush: "sync" },
	);
	function append(role: "user" | "assistant" | "status", content: string) {
		state.messages = [...state.messages, { role, content, id: crypto.randomUUID() }];
	}
	function assistant(text: string) {
		const last = state.messages.at(-1);
		if (last?.role === "assistant") state.messages = [...state.messages.slice(0, -1), { ...last, content: last.content + text }];
		else append("assistant", text);
	}
	function frame(data: Record<string, unknown>) {
		switch (data.type) {
			case "session.created":
				channel?.configure(state.voice);
				break;
			case "response.audio.delta":
				if (typeof data.delta === "string") audio.play(data.delta);
				break;
			case "response.audio_transcript.delta":
			case "response.text.delta":
				if (typeof data.delta === "string") assistant(data.delta);
				break;
			case "conversation.item.input_audio_transcription.completed":
				if (typeof data.transcript === "string") append("user", data.transcript);
				break;
			case "response.done": {
				const last = state.messages.at(-1);
				if (last?.role === "assistant" && last.content) break;
				const text = records(asRecord(data.response)?.output)
					.flatMap((item) => records(item.content))
					.map((item) => item.text || item.transcript)
					.filter((value): value is string => typeof value === "string")
					.join("");
				if (text) append("assistant", text);
				break;
			}
			case "error":
				append("status", t("Error:") + " " + (asRecord(data.error)?.message || json(data.error)));
				break;
		}
	}
	function connect() {
		if (channel || disposed) return;
		const model = options.model();
		if (!model) {
			append("status", t("Please select a model first"));
			return;
		}
		state.connecting = true;
		try {
			audio.initialize();
			channel = openRealtime(model, options.baseUrl(), options.auth(), {
				frame,
				opened() {
					state.connected = true;
					state.connecting = false;
					append("status", "Connected to realtime API");
				},
				closed(error) {
					channel = undefined;
					state.connecting = false;
					state.connected = false;
					state.recording = false;
					recordingEpoch++;
					audio.dispose();
					append("status", error ? "WebSocket error" : "Disconnected");
				},
			});
		} catch {
			state.connecting = false;
			audio.dispose();
			// Browser connection errors may include the negotiated credential.
			append("status", "Connection failed");
		}
	}
	async function startRecording() {
		if (!channel || !state.connected || state.recording) return;
		const current = ++recordingEpoch;
		const active = channel;
		active.configure(state.voice, true);
		try {
			if (
				(await audio.record((value) => {
					if (current === recordingEpoch) active.audio(value);
				})) &&
				current === recordingEpoch
			) {
				state.recording = true;
				append("status", "🎙️ Listening...");
			}
		} catch (error) {
			if (current !== recordingEpoch) return;
			stopRecording();
			append("status", "Microphone error: " + (error instanceof Error ? error.message : String(error)));
		}
	}
	function stopRecording() {
		recordingEpoch++;
		audio.stopRecording();
		state.recording = false;
		if (state.connected) channel?.configure(state.voice);
	}
	function sendText() {
		const text = state.input.trim();
		if (!text || !channel || !state.connected) return;
		channel.text(text);
		append("user", text);
		state.input = "";
	}
	function disconnect() {
		channel?.disconnect();
	}
	function dispose() {
		disposed = true;
		stopWatching();
		disconnect();
	}
	return { state, connect, disconnect, startRecording, stopRecording, sendText, dispose };
}
