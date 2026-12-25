import { t } from "@/features/platform/i18n/Locale";
import type { EndpointType, PlaygroundModel } from "../support/PlaygroundModels";
export const endpointOptions = [
	{ value: "chat", label: "/v1/chat/completions" },
	{ value: "responses", label: "/v1/responses" },
	{ value: "anthropic_messages", label: "/v1/messages" },
	{ value: "image", label: "/v1/images/generations" },
	{ value: "embeddings", label: "/v1/embeddings" },
	{ value: "speech", label: "/v1/audio/speech" },
	{ value: "transcription", label: "/v1/audio/transcriptions" },
	{ value: "realtime", label: "/v1/realtime" },
] as const;
export const voiceOptions = [
	{
		value: "alloy",
		get label() {
			return t("Alloy - Professional and confident");
		},
	},
	{
		value: "ash",
		get label() {
			return t("Ash - Casual and relaxed");
		},
	},
	{
		value: "ballad",
		get label() {
			return t("Ballad - Smooth and melodic");
		},
	},
	{
		value: "coral",
		get label() {
			return t("Coral - Warm and engaging");
		},
	},
	{
		value: "echo",
		get label() {
			return t("Echo - Friendly and conversational");
		},
	},
	{
		value: "fable",
		get label() {
			return t("Fable - Wise and measured");
		},
	},
	{
		value: "nova",
		get label() {
			return t("Nova - Friendly and conversational");
		},
	},
	{
		value: "onyx",
		get label() {
			return t("Onyx - Deep and authoritative");
		},
	},
	{
		value: "sage",
		get label() {
			return t("Sage - Wise and measured");
		},
	},
	{
		value: "shimmer",
		get label() {
			return t("Shimmer - Bright and cheerful");
		},
	},
] as const;
const modeMapping: Record<string, EndpointType> = {
	image_generation: "image",
	video_generation: "video",
	chat: "chat",
	responses: "responses",
	anthropic_messages: "anthropic_messages",
	audio_speech: "speech",
	audio_transcription: "transcription",
	embedding: "embeddings",
	realtime: "realtime",
};
export const endpointForMode = (mode: string | undefined): EndpointType => modeMapping[mode ?? ""] ?? "chat";
export function modelOptions(models: readonly PlaygroundModel[], endpoint?: EndpointType) {
	const candidates = models.filter(
		(model) =>
			!endpoint ||
			!model.mode ||
			endpointForMode(model.mode) === endpoint ||
			(["responses", "anthropic_messages"].includes(endpoint) && endpointForMode(model.mode) === "chat"),
	);
	const seen = new Set<string>();
	return [...candidates]
		.sort((a, b) => Number(b.type === "alias") - Number(a.type === "alias") || a.model_group.localeCompare(b.model_group))
		.flatMap((model) => {
			if (seen.has(model.model_group)) return [];
			seen.add(model.model_group);
			return [{ value: model.model_group, label: (model.type === "alias" ? "Alias: " : t("Model") + " ") + model.model_group }];
		});
}
