import { t } from "@/features/platform/i18n/Locale";
// Define the available test modes
export const TEST_MODES = [
	{
		value: "chat",
		get label() {
			return t("Chat - /chat/completions");
		},
	},
	{
		value: "completion",
		get label() {
			return t("Completion - /completions");
		},
	},
	{
		value: "embedding",
		get label() {
			return t("Embedding - /embeddings");
		},
	},
	{
		value: "audio_speech",
		get label() {
			return t("Audio Speech - /audio/speech");
		},
	},
	{
		value: "audio_transcription",
		get label() {
			return t("Audio Transcription - /audio/transcriptions");
		},
	},
	{
		value: "image_generation",
		get label() {
			return t("Image Generation - /images/generations");
		},
	},
	{
		value: "video_generation",
		get label() {
			return t("Video Generation - /videos");
		},
	},
	{
		value: "rerank",
		get label() {
			return t("Rerank - /rerank");
		},
	},
	{
		value: "realtime",
		get label() {
			return t("Realtime - /realtime");
		},
	},
	{
		value: "batch",
		get label() {
			return t("Batch - /batch");
		},
	},
	{
		value: "ocr",
		get label() {
			return t("OCR - /ocr");
		},
	},
];

// Define the available auto router routing strategies
export const AUTO_ROUTER_MODES = [
	{
		value: "simple-shuffle",
		get label() {
			return t("Simple Shuffle - Random selection from available models");
		},
	},
	{
		value: "least-busy",
		get label() {
			return t("Least Busy - Route to model with lowest current load");
		},
	},
	{
		value: "latency-based",
		get label() {
			return t("Latency Based - Route to model with best response time");
		},
	},
	{
		value: "cost-based",
		get label() {
			return t("Cost Based - Route to most cost-effective model");
		},
	},
	{
		value: "usage-based",
		get label() {
			return t("Usage Based - Route based on historical usage patterns");
		},
	},
	{
		value: "custom",
		get label() {
			return t("Custom - Use custom routing logic defined in config");
		},
	},
];
