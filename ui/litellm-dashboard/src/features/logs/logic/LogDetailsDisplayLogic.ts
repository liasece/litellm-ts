import { t } from "@/features/platform/i18n/Locale";
import type { LogEntry } from "../support/LogsModels";
import { copyText } from "../../content/logic/ClipboardLogic";
import notificationManager from "../../notifications/logic/NotificationManager";
import { asRecord, safeJsonStringify } from "./PrettyMessagesBlocksLogic";
export function formatData(input: unknown): unknown {
	if (typeof input === "string") {
		try {
			return JSON.parse(input) as unknown;
		} catch {
			return input;
		}
	}
	return input;
}
export function hasMessages(value: unknown): boolean {
	return Boolean(value && (Array.isArray(value) ? value.length : typeof value === "object" ? Object.keys(value).length : 0));
}
export function hasResponse(value: unknown): boolean {
	const parsed = formatData(value);
	return Boolean(parsed && Object.keys(Object(parsed)).length);
}
export const guardrailEntries = (value: unknown): Record<string, unknown>[] =>
	(Array.isArray(value) ? value : value ? [value] : []).flatMap((item) => {
		const record = asRecord(item);
		return record ? [record] : [];
	});
export const maskedEntityCount = (entries: Record<string, unknown>[]): number =>
	entries.reduce(
		(sum, entry) =>
			sum +
			Object.values(asRecord(entry.masked_entity_count) ?? {}).reduce<number>(
				(total, count) => total + (typeof count === "number" ? count : 0),
				0,
			),
		0,
	);
export const guardrailLabel = (entries: Record<string, unknown>[]): string =>
	!entries.length ? "-" : entries.length === 1 ? String(entries[0].guardrail_name ?? "-") : entries.length + " guardrails";
/** compact 模式下 body 用该值标记「与顶层 log.messages 相同」。 */
const COMPACT_MESSAGES_REF = "$messages";
/**
 * 还原 compact 详情里的 body 别名。
 *
 * 服务端只保留一份顶层 `messages`，把 `body.messages` / `body.input` 换成
 * `_litellm_ref_messages` / `_litellm_ref_input` 标记；这里用顶层数组填回并删除标记键。
 * 普通数组/对象（旧接口或未压缩的行）原样返回，避免改变既有图片还原与 diff 行为。
 * @param body - 请求体对象
 * @param messages - 顶层 log.messages
 */
export function resolveCompactAliases(body: unknown, messages: unknown): unknown {
	const source = asRecord(body);
	if (!source) return body;
	const messagesRef = source._litellm_ref_messages === COMPACT_MESSAGES_REF,
		inputRef = source._litellm_ref_input === COMPACT_MESSAGES_REF;
	if (!messagesRef && !inputRef) return body;
	const result: Record<string, unknown> = { ...source };
	if (messagesRef) {
		delete result._litellm_ref_messages;
		if (messages !== undefined) result.messages = messages;
	}
	if (inputRef) {
		delete result._litellm_ref_input;
		if (messages !== undefined) result.input = messages;
	}
	return result;
}
export function downstreamRequest(proxy: unknown, messages: unknown, restoreImages = true): unknown {
	const parsed = formatData(proxy || messages),
		record = asRecord(parsed);
	if (!record) return parsed;
	const result = Object.fromEntries(
		Object.entries(record).filter(
			([key]) => !["upstream_request", "upstream_response", "upstream_error_events", "downstream_error"].includes(key),
		),
	);
	const body = resolveCompactAliases(result.body, messages);
	if (restoreImages && Array.isArray(messages) && messages.length) {
		const bodyRecord = asRecord(body);
		if (bodyRecord && Array.isArray(bodyRecord.messages)) return { ...result, body: { ...bodyRecord, messages } };
		if (bodyRecord && Array.isArray(bodyRecord.input)) return { ...result, body: { ...bodyRecord, input: messages } };
	}
	return body === result.body ? result : { ...result, body };
}
export function errorBodyText(value: unknown): string {
	if (value == null) return "";
	return typeof value === "string" ? value : safeJsonStringify(value, true);
}

export interface DownstreamView {
	failed: boolean;
	response: unknown;
	errorText: string;
	unverifiedError: string;
	code: string;
}

/** 老日志的普通错误体可能由结算阶段重新生成，无法证明客户端收到过它。
 * 只有明确记录的下游错误或 Responses 失败终态可以作为下游错误展示。
 */
export function downstreamView(log: LogEntry): DownstreamView {
	const failed = (log.metadata?.status ?? log.status) === "failure";
	const stored = formatData(log.response);
	if (!failed) return { failed, response: stored, errorText: "", unverifiedError: "", code: "" };
	const proxy = asRecord(formatData(log.proxy_server_request));
	const terminal = asRecord(stored);
	const frame = proxy?.downstream_error;
	const unverified = frame == null && terminal?.status !== "failed" && terminal?.error != null;
	const response = frame ?? (unverified ? undefined : stored);
	const error = frame ?? asRecord(response)?.error;
	const details = asRecord(asRecord(error)?.error ?? error);
	const code = details?.code ?? details?.type;
	return {
		failed,
		response,
		errorText: errorBodyText(error),
		unverifiedError: unverified ? errorBodyText(stored) : "",
		code: typeof code === "string" || typeof code === "number" ? String(code) : "",
	};
}
/**
 * 上游请求/响应视图。
 *
 * 上游 body 同样带 compact 标记，直接用顶层 messages 还原，避免 Upstream / Diff 页签
 * 显示缺失的 messages/input。响应体不参与别名还原。
 * @param proxy - log.proxy_server_request
 * @param messages - 顶层 log.messages
 */
export function upstreamRequest(proxy: unknown, messages: unknown): { request: unknown; response: unknown } {
	const record = asRecord(formatData(proxy));
	if (!record) return { request: undefined, response: undefined };
	const request = formatData(record.upstream_request),
		requestRecord = asRecord(request),
		body = requestRecord ? resolveCompactAliases(requestRecord.body, messages) : undefined;
	return {
		request: requestRecord && body !== requestRecord.body ? { ...requestRecord, body } : request,
		response: formatData(record.upstream_response),
	};
}
const pad = (value: number, length = 2) => String(value).padStart(length, "0");
export function detailDate(value: unknown, iso = false): string {
	if (typeof value !== "string" && !(value instanceof Date)) return t("Invalid date");
	const date = new Date(value);
	if (!Number.isFinite(date.getTime())) return t("Invalid date");
	if (iso)
		return (
			date.getFullYear() +
			"-" +
			pad(date.getMonth() + 1) +
			"-" +
			pad(date.getDate()) +
			"T" +
			pad(date.getHours()) +
			":" +
			pad(date.getMinutes()) +
			":" +
			pad(date.getSeconds()) +
			"." +
			pad(date.getMilliseconds(), 3) +
			"Z"
		);
	const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	return (
		months[date.getMonth()] +
		" " +
		date.getDate() +
		", " +
		date.getFullYear() +
		" " +
		(date.getHours() % 12 || 12) +
		":" +
		pad(date.getMinutes()) +
		":" +
		pad(date.getSeconds()) +
		" " +
		(date.getHours() < 12 ? "AM" : "PM")
	);
}
export function relativeDetailDate(value: string, now = Date.now()): string {
	const seconds = Math.round(Math.abs(now - new Date(value).getTime()) / 1000);
	if (!Number.isFinite(seconds)) return t("Invalid date");
	const phrase =
		seconds < 45
			? "a few seconds"
			: seconds < 90
				? "a minute"
				: seconds < 2700
					? Math.round(seconds / 60) + " minutes"
					: seconds < 5400
						? "an hour"
						: seconds < 79200
							? Math.round(seconds / 3600) + " hours"
							: seconds < 129600
								? "a day"
								: seconds < 2246400
									? Math.round(seconds / 86400) + " days"
									: seconds < 3888000
										? "a month"
										: seconds < 29808000
											? Math.round(seconds / 2592000) + " months"
											: seconds < 47088000
												? "a year"
												: Math.round(seconds / 31536000) + " years";
	return new Date(value).getTime() > now ? "in " + phrase : phrase + " ago";
}
export function sessionStats(logs: LogEntry[]) {
	const starts = logs.map((log) => new Date(log.startTime).getTime()).filter(Number.isFinite),
		ends = logs.map((log) => new Date(log.endTime ?? log.startTime).getTime()).filter(Number.isFinite);
	return {
		count: logs.length,
		spend: logs.reduce((sum, log) => sum + (log.spend ?? 0), 0),
		duration: starts.length && ends.length ? (Math.max(...ends) - Math.min(...starts)) / 1000 : 0,
		llm: logs.filter((log) => !isAgent(log) && !isMcp(log)).length,
		agent: logs.filter(isAgent).length,
		mcp: logs.filter(isMcp).length,
	};
}
export const isMcp = (log: LogEntry): boolean => log.call_type === "call_mcp_tool" || log.call_type === "list_mcp_tools";
export const isAgent = (log: LogEntry): boolean => log.call_type === "asend_message";
export function eventDisplayName(log: LogEntry): string {
	if (log.metadata?.internal_call_type === "builtin_capability")
		return t("Built-in ·") + " " + String(log.metadata.builtin_capability ?? "unknown");
	const raw = (log.model || "").trim();
	if (isMcp(log))
		return (
			raw
				.replace(/^mcp:\s*/i, "")
				.split("/")
				.pop() ||
			raw ||
			"mcp_tool"
		);
	const segment = (raw.split("/").pop() || raw).replace(/-20\d{6}.*$/i, "").replace(/:.*$/, "");
	return segment.match(/claude-[a-z0-9-]+/i)?.[0] || segment || "llm_call";
}
export async function copyDetail(value: string, message = "Copied!") {
	try {
		await copyText(value);
	} catch {
		return;
	}
	notificationManager.success(message);
}
