/**
 * DevEco Code 的账号级模型目录。
 *
 * 上游 `GET /codeGenie/modelConfig` 返回的是「模型分组 + 组内配置」，不是 OpenAI
 * 风格的扁平列表；同一个 `model_id` 可能出现在多个分组里，`task_default_model_map`
 * 的 `blacklist` 还会点名不能使用的模型。这里把三件事一次做完：拆分组、去重、
 * 排除黑名单，并把 `thinking_mode` / `reasoning_effort` 这类云端配置归一化成
 * 目录元信息。
 *
 * 目录是账号级的：换了账号，可用模型和思考档位都可能不同。因此这里只提供纯解析
 * 与拉取，缓存和「用哪个账号拉」由 Provider 适配器决定。
 */

import { ApiError } from "../../../core/api/ApiError";
import type { SubscriptionCatalogModel } from "../types";

/** DevEco Code 的图形控制台基址。 */
export const DEVECO_STUDIO_BASE = "https://cn.devecostudio.huawei.com";

/** 请求模型目录时声明的客户端版本；与 DevEco Code 0.3.1-stable 一致。 */
export const DEVECO_CLIENT_VERSION = "0.3.1-stable";

/** 模型目录拉取超时（毫秒）。 */
export const DEVECO_CATALOG_TIMEOUT_MS = 15_000;

/** 目录缺失输出上限时的回退值，与 DevEco Code 的 makeModel 默认值一致。 */
const DEFAULT_CONTEXT_WINDOW = 32_768;
/** 目录缺失上下文窗口时的回退值。 */
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;

/** 允许出现在 `input_modalities` 里的模态；未知值不进入元信息。 */
const KNOWN_MODALITIES = new Set(["text", "image", "audio", "video", "pdf"]);

/** 一个模型在账号目录里的归一化结果。 */
export interface DevecoModelEntry {
	/** 上游模型 ID。 */
	readonly id: string;
	/** 分组英文名。 */
	readonly group: string;
	/** 分组中文名；上游未提供时缺省。 */
	readonly groupCn?: string;
	/** 是否推理模型（`thinking_mode === "on"`）。 */
	readonly reasoning: boolean;
	/** 是否支持工具调用（`tool_call_mode === "tool_calls"`）。 */
	readonly tools: boolean;
	/** 上下文窗口。 */
	readonly contextWindow: number;
	/** 单次最大输出。 */
	readonly maxOutputTokens: number;
	/** 可选的思考档位。 */
	readonly reasoningLevels: readonly string[];
	/** 云端默认思考档位；不在可选档位里时缺省。 */
	readonly defaultReasoningEffort?: string;
	/** 输入模态。 */
	readonly inputModalities: readonly string[];
	/** 上游原始条目，保留给排查与上游元信息解析。 */
	readonly raw: Record<string, unknown>;
}

/**
 * 内置回退目录。
 *
 * 目录接口需要有效凭据，冷启动或上游抖动时至少要保证公开文档里的两个模型还能被
 * 选中。这里不写上下文窗口和思考档位：这些只有账号目录知道，猜一个值会让请求
 * 侧按错误的上限裁剪。
 */
export const DEVECO_FALLBACK_MODELS: readonly SubscriptionCatalogModel[] = Object.freeze([
	Object.freeze({
		id: "DeepSeek-V4.1-Flash-1017",
		upstreamId: "DeepSeek-V4.1-Flash-1017",
		displayName: "DeepSeek V4.1 Flash 1017 (DevEco Code)",
		protocol: "chat",
		metadata: Object.freeze({ builtin: true, group: "DeepSeek" }),
	}),
	Object.freeze({
		id: "GLM-5.3",
		upstreamId: "GLM-5.3",
		displayName: "GLM 5.3 (DevEco Code)",
		protocol: "chat",
		metadata: Object.freeze({ builtin: true, group: "GLM" }),
	}),
]);

/**
 * 解析目录中的 JSON 字符串或旧数组形态的思考档位。
 * @param raw - `reasoning_effort` 原值
 */
export function parseDevecoReasoningEfforts(raw: unknown): {
	readonly levels: readonly string[];
	readonly default?: string;
} {
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		if (raw.trim().length === 0) {
			return { levels: [] };
		}
		try {
			parsed = JSON.parse(raw) as unknown;
		} catch {
			return { levels: [] };
		}
	}
	if (Array.isArray(parsed)) {
		return { levels: textItems(parsed) };
	}
	if (parsed === null || typeof parsed !== "object") {
		return { levels: [] };
	}
	const record = parsed as Record<string, unknown>;
	const levelValue = record["level"];
	const levels = Array.isArray(levelValue) ? textItems(levelValue) : [];
	const fallback = typeof record["default"] === "string" ? record["default"].trim() : "";
	return fallback.length > 0 && levels.includes(fallback) ? { levels: levels, default: fallback } : { levels: levels };
}

/**
 * 从 modelConfig 的响应体解析出账号目录。
 * @param payload - 上游 JSON
 * @throws {ApiError} 响应不是对象、code 非 200 或缺少 inner_models 时抛出
 */
export function parseDevecoModelConfig(payload: unknown): readonly DevecoModelEntry[] {
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
		throw ApiError.unavailable("DevEco Code 模型目录不是 JSON 对象");
	}
	const root = payload as Record<string, unknown>;
	const code = numberValue(root["code"]);
	if (code !== undefined && code !== 200) {
		const message = textValue(root["message"]) ?? textValue(root["msg"]) ?? textValue(root["errorMsg"]);
		throw ApiError.unavailable(`DevEco Code 模型目录返回 code ${code}${message ? `：${message}` : ""}`);
	}
	const body = recordValue(root["body"]);
	const groups = body ? body["inner_models"] : undefined;
	if (!Array.isArray(groups)) {
		throw ApiError.unavailable("DevEco Code 模型目录缺少 inner_models");
	}
	const excluded = new Set(blacklistOf(groups));
	const entries = new Map<string, DevecoModelEntry>();
	for (const group of groups) {
		const groupRecord = recordValue(group);
		if (!groupRecord) {
			continue;
		}
		const groupName = textValue(groupRecord["group_name"]) ?? "";
		const groupCn = textValue(groupRecord["group_name_cn"]);
		const configs = groupRecord["model_configs"];
		if (!Array.isArray(configs)) {
			continue;
		}
		for (const config of configs) {
			const record = recordValue(config);
			const id = record ? textValue(record["model_id"]) : undefined;
			if (!record || !id || excluded.has(id)) {
				continue;
			}
			const reasoning = textValue(record["thinking_mode"]) === "on";
			const efforts = reasoning ? parseDevecoReasoningEfforts(record["reasoning_effort"]) : { levels: [] };
			const inputModalities = modalitiesOf(record["input_modalities"]);
			const contextWindow = positiveNumber(record["context_window"]) ?? DEFAULT_CONTEXT_WINDOW;
			const maxOutputTokens = positiveNumber(record["output"]) ?? DEFAULT_MAX_OUTPUT_TOKENS;
			// 同一模型跨组出现时后出现的配置覆盖前面的，与 DevEco Code 的目录投影一致。
			entries.set(id, {
				id: id,
				group: groupName,
				...(groupCn ? { groupCn: groupCn } : {}),
				reasoning: reasoning,
				tools: textValue(record["tool_call_mode"]) === "tool_calls",
				contextWindow: contextWindow,
				maxOutputTokens: maxOutputTokens,
				reasoningLevels: efforts.levels,
				...(efforts.default ? { defaultReasoningEffort: efforts.default } : {}),
				inputModalities: inputModalities,
				raw: record,
			});
		}
	}
	return [...entries.values()];
}

/**
 * 把账号目录映射成公开目录项。
 * @param entries - 已解析的账号目录
 */
export function devecoCatalogModels(entries: readonly DevecoModelEntry[]): readonly SubscriptionCatalogModel[] {
	return entries.map((entry) => ({
		id: entry.id,
		upstreamId: entry.id,
		displayName: entry.id,
		protocol: "chat",
		metadata: {
			group: entry.group,
			...(entry.groupCn ? { groupCn: entry.groupCn } : {}),
			contextWindow: entry.contextWindow,
			maxOutputTokens: entry.maxOutputTokens,
			supportsReasoning: entry.reasoning,
			supportsTools: entry.tools,
			supportsVision: entry.inputModalities.includes("image"),
			...(entry.reasoningLevels.length === 0 ? {} : { reasoningLevels: entry.reasoningLevels }),
			...(entry.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: entry.defaultReasoningEffort }),
			inputModalities: entry.inputModalities,
			builtin: false,
		},
	}));
}

/**
 * 用访问令牌拉取账号目录。
 * @param accessToken - 30 分钟有效的 access token
 * @param fetchImpl - 注入的 fetch；测试使用
 * @param timeoutMs - 超时毫秒
 * @throws {ApiError} 凭据为空、网络失败、HTTP 非 2xx 或目录格式无效时抛出
 */
export async function fetchDevecoModelConfig(
	accessToken: string,
	fetchImpl: typeof fetch = fetch,
	timeoutMs: number = DEVECO_CATALOG_TIMEOUT_MS,
): Promise<readonly DevecoModelEntry[]> {
	const token = accessToken.trim();
	if (token.length === 0) {
		throw ApiError.unavailable("DevEco Code 账号缺少 access token，请重新登录");
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(
			`${DEVECO_STUDIO_BASE}/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.${DEVECO_CLIENT_VERSION}`,
			{
				method: "GET",
				headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
				signal: controller.signal,
			},
		);
		if (response.status === 401 || response.status === 403) {
			throw ApiError.unavailable("DevEco Code 拒绝了这个登录，请重新登录");
		}
		if (!response.ok) {
			throw ApiError.unavailable(`DevEco Code 模型目录返回 HTTP ${response.status}`);
		}
		let payload: unknown;
		try {
			payload = (await response.json()) as unknown;
		} catch {
			throw ApiError.unavailable("DevEco Code 模型目录不是合法 JSON");
		}
		return parseDevecoModelConfig(payload);
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		const reason = error instanceof Error ? error.message : String(error);
		throw ApiError.unavailable(`DevEco Code 模型目录请求失败：${reason}`);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 读取 `task_default_model_map.blacklist`。
 *
 * 上游把黑名单放在分组上而不是全局，且只有带这个字段的分组才携带它；多个分组同时
 * 有时以最后一个为准，与 DevEco Code 的 `findLast` 行为一致。
 * @param groups - `inner_models` 数组
 */
function blacklistOf(groups: readonly unknown[]): readonly string[] {
	let raw = "";
	for (const group of groups) {
		const record = recordValue(group);
		const map = record ? recordValue(record["task_default_model_map"]) : undefined;
		const value = map ? map["blacklist"] : undefined;
		if (typeof value === "string") {
			raw = value;
		}
	}
	return raw
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
}

/**
 * 过滤出合法模态；空列表按 DevEco Code 的默认值回退到纯文本。
 * @param value - `input_modalities` 原值
 */
function modalitiesOf(value: unknown): readonly string[] {
	if (!Array.isArray(value)) {
		return ["text"];
	}
	const result = value.filter((item): item is string => typeof item === "string" && KNOWN_MODALITIES.has(item));
	return result.length === 0 ? ["text"] : [...new Set(result)];
}

/**
 * 只保留非空字符串。
 * @param value - 原数组
 */
function textItems(value: readonly unknown[]): readonly string[] {
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

/**
 * 对象/数组判别。
 * @param value - 原值
 */
function recordValue(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * 字符串字段。
 * @param value - 原值
 */
function textValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * 数字字段，兼容数字字符串。
 * @param value - 原值
 */
function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/**
 * 正数字段；0 与负数视为缺失。
 * @param value - 原值
 */
function positiveNumber(value: unknown): number | undefined {
	const parsed = numberValue(value);
	return parsed !== undefined && parsed > 0 ? Math.trunc(parsed) : undefined;
}
