import { t } from "@/features/platform/i18n/Locale";
import type { SessionTimelineEvent as SessionTimelineItem } from "../support/SessionTimelineModels";
export interface IdeOpenedFileContext {
	path: string | null;
	description: string;
}

export interface ParsedIdeOpenedFileContent {
	contexts: IdeOpenedFileContext[];
	remainingContent: string;
}

export type UserContextBlock =
	| { kind: "ide_opened_file"; context: IdeOpenedFileContext }
	| { kind: "system_reminder"; content: string }
	| { kind: "transcript"; content: string };

export interface ParsedUserContextContent {
	blocks: UserContextBlock[];
	remainingContent: string;
}

export type TranscriptEntryKind = "user" | "assistant" | "system" | "tool" | "text";

export interface TranscriptEntry {
	kind: TranscriptEntryKind;
	label: string;
	content: string;
	toolName?: string;
}

const IDE_OPENED_FILE_PREFIX = /^\s*<ide_opened_file>([\s\S]*?)<\/ide_opened_file>\s*/;
const USER_CONTEXT_PREFIX = /^\s*<(ide_opened_file|system-reminder|transcript)>([\s\S]*?)<\/\1>\s*/;
const IDE_OPENED_FILE_DESCRIPTION =
	/^The user opened the file ([\s\S]+?) in the IDE\.\s*(?:This may or may not be related to the current task\.)?\s*$/;
const TRANSCRIPT_ROLE_PREFIX = /^(User|Assistant|System|Tool):\s*([\s\S]*)$/i;
const TRANSCRIPT_TOOL_NAMES = new Set([
	"Bash",
	"Read",
	"Edit",
	"Write",
	"Glob",
	"Grep",
	"WebFetch",
	"WebSearch",
	"Task",
	"TodoWrite",
	"NotebookEdit",
]);

function parseIdeOpenedFileDescription(description: string): IdeOpenedFileContext {
	const descriptionMatch = description.match(IDE_OPENED_FILE_DESCRIPTION);
	return {
		path: descriptionMatch?.[1]?.trim() || null,
		description: description,
	};
}

/**
 * Claude Code prepends IDE state to a real user prompt as an XML-like text tag.
 * Only consume complete tags at the beginning of the message: XML included in a
 * user's question or an incomplete provider payload must remain ordinary text.
 */
export function parseIdeOpenedFilePrefixes(content: string): ParsedIdeOpenedFileContent {
	const contexts: IdeOpenedFileContext[] = [];
	let remainingContent = content;
	for (let match = remainingContent.match(IDE_OPENED_FILE_PREFIX); match; match = remainingContent.match(IDE_OPENED_FILE_PREFIX)) {
		const description = match[1]?.trim() ?? "";
		contexts.push(parseIdeOpenedFileDescription(description));
		remainingContent = remainingContent.slice(match[0].length);
	}
	return { contexts: contexts, remainingContent: remainingContent.trimStart() };
}

/**
 * Claude Code may prepend multiple context tags to one real user prompt. Parse
 * only complete leading tags and keep their original order so reminders, IDE
 * files, and the user's text can be rendered together without duplication.
 */
export function parseUserContextPrefixes(content: string): ParsedUserContextContent {
	const blocks: UserContextBlock[] = [];
	let remainingContent = content;
	for (let match = remainingContent.match(USER_CONTEXT_PREFIX); match; match = remainingContent.match(USER_CONTEXT_PREFIX)) {
		const tagName = match[1];
		const tagContent = match[2]?.trim() ?? "";
		if (tagName === "ide_opened_file") {
			blocks.push({ kind: "ide_opened_file", context: parseIdeOpenedFileDescription(tagContent) });
		} else if (tagName === "system-reminder") {
			blocks.push({ kind: "system_reminder", content: tagContent });
		} else {
			blocks.push({ kind: "transcript", content: tagContent });
		}
		remainingContent = remainingContent.slice(match[0].length);
	}
	return { blocks: blocks, remainingContent: remainingContent.trimStart() };
}

/**
 * Transcript payloads are human-readable summaries rather than a stable API
 * schema. Blank lines delimit records; explicit role prefixes and a conservative
 * allowlist identify known Claude Code tool records without misclassifying an
 * ordinary English sentence as a tool call.
 */
export function parseTranscriptEntries(content: string): TranscriptEntry[] {
	return content
		.trim()
		.split(/\n\s*\n+/)
		.map((paragraph) => paragraph.trim())
		.filter(Boolean)
		.map((paragraph) => {
			const roleMatch = paragraph.match(TRANSCRIPT_ROLE_PREFIX);
			if (roleMatch) {
				const role = roleMatch[1]?.toLowerCase();
				const roleContent = roleMatch[2]?.trim() ?? "";
				if (role === "user") return { kind: "user", label: t("User"), content: roleContent };
				if (role === "assistant") return { kind: "assistant", label: t("Assistant"), content: roleContent };
				if (role === "system") return { kind: "system", label: t("System"), content: roleContent };
				return { kind: "tool", label: t("Tool"), toolName: "Tool", content: roleContent };
			}

			const firstSpace = paragraph.indexOf(" ");
			const possibleToolName = firstSpace > 0 ? paragraph.slice(0, firstSpace) : paragraph;
			if (TRANSCRIPT_TOOL_NAMES.has(possibleToolName)) {
				return {
					kind: "tool",
					label: t("Tool"),
					toolName: possibleToolName,
					content: firstSpace > 0 ? paragraph.slice(firstSpace + 1).trim() : "",
				};
			}
			return { kind: "text", label: t("Record"), content: paragraph };
		});
}

export interface ToolArgumentEntry {
	key: string;
	value: string;
	structured: boolean;
}

const TOOL_ARGUMENT_SUMMARY_KEYS = [
	"query",
	"queries",
	"url",
	"path",
	"file_path",
	"command",
	"description",
	"pattern",
	"prompt",
	"question",
	"instructions",
	"action",
];

function stringifyArgumentValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === null || value === undefined) return String(value);
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

/** 把工具参数展开成适合逐项渲染的键值对；对象和数组保留缩进。 */
export function toolArgumentEntries(args: Record<string, unknown> | undefined): ToolArgumentEntry[] {
	return Object.entries(args ?? {}).map(([key, value]) => ({
		key,
		value: stringifyArgumentValue(value),
		structured: typeof value === "object" && value !== null,
	}));
}

/**
 * 把参数值压成适合单行摘要的形式。
 *
 * 数组里的字符串按「调用了几次」并列，结构化对象退化为紧凑 JSON；这里只服务未展开
 * 时的扫读，完整缩进版本仍由 {@link toolArgumentEntries} 提供。
 * @param value - 原始参数值
 */
function compactArgumentValue(value: unknown): string {
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]";
		if (value.every((item) => typeof item === "string")) {
			const shown = value.slice(0, 3).map((item) => `"${String(item)}"`);
			return value.length > 3 ? `${shown.join(" · ")} · 等 ${value.length} 项` : shown.join(" · ");
		}
		if (value.every((item) => typeof item === "number" || typeof item === "boolean")) return value.join(", ");
		return `${value.length} 项`;
	}
	if (typeof value === "object" && value !== null) {
		try {
			return JSON.stringify(value) ?? String(value);
		} catch {
			return String(value);
		}
	}
	return String(value);
}

/**
 * 工具卡片头部的单行参数摘要。
 *
 * 优先选 query、url、path 等能说明「调用了什么」的字段，最多并列两个已知键；
 * 没有已知键时退回第一个标量。只取一行并截断，完整参数在展开区展示。
 * @param args - 解析后的工具参数
 * @param limit - 摘要的最大字符数
 */
export function summarizeToolArguments(args: Record<string, unknown> | undefined, limit = 160): string {
	const entries = toolArgumentEntries(args);
	if (entries.length === 0) return "";
	const preferred = TOOL_ARGUMENT_SUMMARY_KEYS.map((key) => entries.find((entry) => entry.key === key)).filter(
		(entry): entry is ToolArgumentEntry => entry !== undefined,
	);
	const chosen = preferred.length > 0 ? preferred.slice(0, 2) : [entries.find((entry) => !entry.structured) ?? entries[0]!];
	const text = chosen
		.map((entry) => `${entry.key}: ${compactArgumentValue(args?.[entry.key]).replace(/\s+/g, " ").trim()}`)
		.filter((part) => !part.endsWith(": "))
		.join(" · ");
	if (!text) return "";
	return text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
}

export interface CollapsedTextPreview {
	/** 规范化后的预览文本；空内容返回空串，由调用方决定占位文案 */
	text: string;
	/** 是否因为超过长度上限而截断 */
	truncated: boolean;
}

/**
 * 未展开时显示的返回结果预览。
 *
 * 短内容保留换行和完整句子，长内容按字符上限截断，再由 CSS 做行数兜底；
 * 这样「一行命令输出」这类短结果不必展开就能看完。
 * @param text - 原始返回文本
 * @param limit - 保留的最大字符数
 */
export function summarizeTextPreview(text: string, limit = 260): CollapsedTextPreview {
	const normalized = text
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (!normalized) return { text: "", truncated: false };
	if (normalized.length > limit) return { text: `${normalized.slice(0, limit).trimEnd()}…`, truncated: true };
	// 字符数不多但换行很多时，整段铺开仍会淹没时间线；交给 CSS 的三行上限收敛。
	if (normalized.split("\n").length > 8) return { text: normalized, truncated: true };
	return { text: normalized, truncated: false };
}

/** 内置能力展示名；未知能力保留原标识，避免把新能力误标成其它类型。 */
export function capabilityLabel(capability: string): string {
	switch (capability) {
		case "web":
			return t("Web");
		case "vision":
			return t("Vision");
		case "image_generation":
			return t("Image generation");
		default:
			return capability;
	}
}

/** 内部调用阶段展示名。 */
export function internalStageLabel(stage: string | undefined): string {
	if (stage === "handler") return t("Tool execution");
	if (stage === "continuation") return t("Continuation");
	return stage ?? "";
}

/** 把毫秒格式化为紧凑的耗时文本。 */
export function formatDurationMs(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value) || value < 0) return "";
	return value < 1_000 ? `${Math.round(value)} ms` : `${(value / 1_000).toFixed(2)} s`;
}

export function orderSessionTimeline(timeline: SessionTimelineItem[], newestFirst: boolean): SessionTimelineItem[] {
	// The API connects cumulative request histories; timestamps only indicate
	// when a snapshot was recorded and cannot recover message order within it.
	return newestFirst ? [...timeline].reverse() : [...timeline];
}

export function formatSessionKey(key: { alias: string | null; hash: string }): string {
	if (key.alias?.trim()) return key.alias.trim();
	const hash = key.hash.trim();
	if (!hash) return t("Unknown key");
	return hash.length <= 16 ? hash : `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}
