import { t } from "@/features/platform/i18n/Locale";
import { isVNode } from "vue";
import { titleFor, classifyGeneralMessage } from "./NotificationClassificationLogic";
import { notificationStore } from "../stores/NotificationStore";
import { type NotificationConfig, type NotificationContent, type NotificationKind } from "../support/NotificationModels";
const defaults: Record<NotificationKind, { title: string; duration: number }> = {
	error: {
		get title() {
			return t("Error");
		},
		duration: 6,
	},
	warning: {
		get title() {
			return t("Warning");
		},
		duration: 5,
	},
	info: {
		get title() {
			return t("Info");
		},
		duration: 4,
	},
	success: {
		get title() {
			return t("Success");
		},
		duration: 3.5,
	},
};
function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
function normalize(
	input: NotificationContent | NotificationConfig,
	type: NotificationKind,
): NotificationConfig & { message: NotificationContent; duration: number } {
	const config = typeof input === "string" || isVNode(input) ? { description: input } : input;
	return { ...config, message: config.message ?? defaults[type].title, duration: config.duration ?? defaults[type].duration };
}
function send(type: NotificationKind, input: NotificationContent | NotificationConfig) {
	return notificationStore.push(type, normalize(input, type));
}
function numeric(value: unknown): number | undefined {
	return typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number.parseInt(value, 10) : undefined;
}
function status(input: unknown): number | undefined {
	const source = object(input);
	return numeric(object(source.response).status) ?? numeric(source.status_code) ?? numeric(source.code);
}
function parseError(value: unknown): string {
	if (!value) return t("An unknown error occurred");
	if (typeof value === "string") return value;
	const source = object(value);
	if (source.message) {
		const message = String(source.message);
		try {
			const parsed: unknown = JSON.parse(message);
			const nested = object(object(parsed).error).message;
			return typeof nested === "string" ? nested : typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 2);
		} catch {
			return message;
		}
	}
	const data = object(source.response).data;
	if (data) {
		if (typeof data === "string") return data;
		const record = object(data);
		if (record.message) return String(record.message);
		if (record.error) {
			const err = record.error;
			return typeof err === "string" ? err : String(object(err).message || JSON.stringify(err));
		}
	}
	return String(value);
}
function description(input: unknown): string {
	if (typeof input === "string") return input;
	const source = object(input),
		response = object(object(source.response).data);
	return parseError(object(response.error).message ?? response.message ?? response.error ?? source.detail ?? source.message ?? input);
}
export const notificationManager = {
	error: (input: NotificationContent | NotificationConfig) => send("error", input),
	warning: (input: NotificationContent | NotificationConfig) => send("warning", input),
	info: (input: NotificationContent | NotificationConfig) => send("info", input),
	success: (input: NotificationContent | NotificationConfig) => send("success", input),
	fromBackend(input: unknown, extra: Omit<NotificationConfig, "message" | "description"> = {}) {
		const code = status(input),
			text = description(input),
			base = { ...extra, description: text };
		const source = object(input);
		if (code !== undefined || input instanceof Error || typeof input === "string" || "error" in source || "detail" in source) {
			const title = titleFor(code, text);
			if (
				["Rate Limit Exceeded", "Info", "Budget Exceeded", "Feature Unavailable", "Content Blocked", "Integration Error"].includes(
					title,
				)
			)
				return send("warning", { ...base, message: t(title), duration: extra.duration ?? 7 });
			if (title === "Server Error") return send("error", { ...base, message: t(title), duration: extra.duration ?? 8 });
			if (["Request Error", "Authentication Error", "Access Denied", "Not Found", "Error", "Already Exists"].includes(title))
				return send("error", { ...base, message: t(title), duration: extra.duration ?? 6 });
			return send("info", { ...base, message: t(title), duration: extra.duration ?? 4 });
		}
		const classified = classifyGeneralMessage(text);
		if (classified?.kind === "success") return send("success", { ...base, message: classified.title, duration: extra.duration ?? 3.5 });
		if (classified?.kind === "warning") return send("warning", { ...base, message: classified.title, duration: extra.duration ?? 6 });
		return send("info", { ...base, message: classified?.title ?? t("Info"), duration: extra.duration ?? 4 });
	},
	clear: () => notificationStore.clear(),
};
export default notificationManager;
