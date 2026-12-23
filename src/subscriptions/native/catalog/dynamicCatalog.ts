/**
 * CommandCode / OpenCode Go 动态模型目录。
 *
 * 两家供应商的目录都来自上游 `GET {base}/models`（OpenAI 风格 `{data:[...]}` 信封），
 * 认证是 `Authorization: Bearer <API key>`。这里的职责只有三件事：按插件实现的
 * URL / 请求头拉取、把条目映射成 {@link SubscriptionCatalogModel}、给模型标上路由
 * 协议提示。刷新节奏、前缀、协议开关等策略仍由调用方决定。
 *
 * 拉取失败（无 key、网络错误、非 2xx、信封缺失）一律回退到内置列表：动态目录不可用
 * 时仍要有可展示、可路由的模型。回退返回的数组与 {@link builtinCatalogForSource}
 * 是同一个冻结数组，调用方可以用 `===` 判断本次结果是内置回退。
 */

import { commandCodeWireProtocolFromEntry } from "../commandcodeEndpoints";
import { openCodeRouteByFamily, openCodeWireProtocol } from "../opencodeProtocol";
import { isOpenKodoChatEntry, openKodoProtocolFromRecord } from "../openkodoProtocol";
import type { SubscriptionCatalogModel, SubscriptionWireProtocol } from "../types";

/** CommandCode 上游基址（插件 config.DefaultBaseURL）。 */
export const COMMANDCODE_API_BASE = "https://api.commandcode.ai/provider/v1";

/** OpenCode Go 上游基址（插件 config.DefaultBaseURL）。 */
export const OPENCODE_API_BASE = "https://opencode.ai/zen/go/v1";

/** OpenKodo 上游根地址（官方文档 Anthropic 面的 Base URL 带这段前缀）。 */
export const OPENKODO_API_ORIGIN = "https://api.openkodo.ai";

/** OpenKodo 的 OpenAI 兼容面基址（Chat Completions / Responses / Models）。 */
export const OPENKODO_API_BASE = `${OPENKODO_API_ORIGIN}/v1`;

/** OpenKodo 公开模型目录；无需凭据，带价格、上下文与协议能力。 */
export const OPENKODO_PUBLIC_MODELS_URL = `${OPENKODO_API_ORIGIN}/api/public/models`;

/** 目录请求超时（毫秒）。 */
export const DYNAMIC_CATALOG_TIMEOUT_MS = 15_000;

/** 有动态目录的来源。 */
export type DynamicCatalogSource = "commandcode" | "opencode-go" | "openkodo";

/** CommandCode 的名称兜底路由：只有 Claude 家族必须走 messages，其余走 responses。 */
const COMMANDCODE_CLAUDE_ROUTE: SubscriptionWireProtocol = "messages";
const COMMANDCODE_DEFAULT_ROUTE: SubscriptionWireProtocol = "responses";

/**
 * 按模型名推断 CommandCode 的路由。
 *
 * 只在条目没有声明 `supported_endpoints` 时使用（冷启动、老缓存、测试桩）。线上目录
 * 每个条目都带声明，按名字猜会把「只能用 chat」的条目判成 responses 并得到上游 400。
 * @param id - 上游模型 ID（可带 vendor 前缀）
 */
function commandCodeRouteByFamily(id: string): SubscriptionWireProtocol {
	const name = id.trim().toLowerCase();
	const lastSegment = name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
	return lastSegment.startsWith("claude") ? COMMANDCODE_CLAUDE_ROUTE : COMMANDCODE_DEFAULT_ROUTE;
}

/**
 * 内置回退目录。
 *
 * 两家插件都没有随包静态目录，这里只保留本仓库文档声明的公开示例模型
 * （`native/subscriptions/README.md` 的部署表），保证目录刷新失败时仍有一个可路由项。
 */
const BUILTIN_CATALOG: Readonly<Record<DynamicCatalogSource, readonly SubscriptionCatalogModel[]>> = Object.freeze({
	commandcode: Object.freeze([
		Object.freeze({
			id: "deepseek/deepseek-v4.1-flash",
			upstreamId: "deepseek/deepseek-v4.1-flash",
			displayName: "DeepSeek V4.1 Flash (CommandCode)",
			protocol: "responses",
			metadata: Object.freeze({ builtin: true }),
		}),
	]),
	"opencode-go": Object.freeze([
		Object.freeze({
			id: "deepseek-v4.1-flash",
			upstreamId: "deepseek-v4.1-flash",
			displayName: "DeepSeek V4.1 Flash (OpenCode Go)",
			protocol: "chat",
			metadata: Object.freeze({ builtin: true }),
		}),
	]),
	openkodo: Object.freeze([
		Object.freeze({
			id: "deepseek-v4.1-flash-1017",
			upstreamId: "deepseek-v4.1-flash-1017",
			displayName: "DeepSeek V4.1 Flash 1017 (OpenKodo)",
			protocol: "responses",
			metadata: Object.freeze({ builtin: true }),
		}),
	]),
});

/** 动态目录请求参数。 */
interface DynamicCatalogRequest {
	/** 来源。 */
	readonly source: DynamicCatalogSource;
	/** API key。 */
	readonly apiKey: string;
	/** 目录 URL。 */
	readonly url: string;
	/** fetch 实现。 */
	readonly fetchImpl: typeof fetch;
}

/** 一次目录拉取的结果；失败时 models 为 null。 */
interface DynamicCatalogFetch {
	/** 解析出的模型；失败为 null。 */
	readonly models: readonly SubscriptionCatalogModel[] | null;
	/** 失败原因（不含 key）。 */
	readonly error?: string;
}

/**
 * 内置回退目录。
 * @param source - 动态来源
 * @returns 冻结的模型列表；刷新失败时 {@link fetchCommandCodeCatalog} /
 * {@link fetchOpenCodeCatalog} 返回的就是这个数组
 */
export function builtinCatalogForSource(source: DynamicCatalogSource): readonly SubscriptionCatalogModel[] {
	return BUILTIN_CATALOG[source];
}

/**
 * 拉取 CommandCode 目录。
 * @param apiKey - CommandCode API key；空值表示没有可用凭据，直接回退内置目录
 * @param fetchImpl - 注入的 fetch；测试使用
 * @returns 上游目录；失败时回退内置目录
 */
export async function fetchCommandCodeCatalog(
	apiKey: string,
	fetchImpl: typeof fetch = fetch,
): Promise<readonly SubscriptionCatalogModel[]> {
	const result = await requestCatalog({
		source: "commandcode",
		apiKey: apiKey,
		url: `${COMMANDCODE_API_BASE}/models`,
		fetchImpl: fetchImpl,
	});
	return result.models ?? builtinCatalogForSource("commandcode");
}

/**
 * 拉取 OpenCode Go 目录。
 * @param apiKey - OpenCode Go API key；空值表示没有可用凭据，直接回退内置目录
 * @param fetchImpl - 注入的 fetch；测试使用
 * @returns 上游目录；失败时回退内置目录
 */
export async function fetchOpenCodeCatalog(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<readonly SubscriptionCatalogModel[]> {
	const result = await requestCatalog({
		source: "opencode-go",
		apiKey: apiKey,
		url: `${OPENCODE_API_BASE}/models`,
		fetchImpl: fetchImpl,
	});
	return result.models ?? builtinCatalogForSource("opencode-go");
}

/**
 * 拉取 OpenKodo 目录。
 *
 * 账号目录 `GET /v1/models` 决定这个 key 真正可用的模型；公开目录
 * `GET /api/public/models` 提供价格、上下文、厂商与能力，合并后给出协议判定。
 * 账号目录失败或没有 key 时退回公开目录；两者都不可用时才用内置回退项。
 * 公开目录的 `id` 是 UUID，真正的模型 ID 在 `code` 字段。
 * @param apiKey - OpenKodo API key；空值只拉公开目录
 * @param fetchImpl - 注入的 fetch；测试使用
 * @returns 上游目录；失败时回退内置目录
 */
export async function fetchOpenKodoCatalog(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<readonly SubscriptionCatalogModel[]> {
	const key = apiKey.trim();
	const [accountEntries, publicEntries] = await Promise.all([
		key.length === 0 ? Promise.resolve(undefined) : requestCatalogEntries(`${OPENKODO_API_BASE}/models`, key, fetchImpl),
		requestCatalogEntries(OPENKODO_PUBLIC_MODELS_URL, "", fetchImpl),
	]);
	const primary = accountEntries !== undefined && accountEntries.length > 0 ? accountEntries : publicEntries;
	if (primary === undefined || primary.length === 0) {
		return builtinCatalogForSource("openkodo");
	}
	const publicById = new Map<string, Record<string, unknown>>();
	for (const entry of publicEntries ?? []) {
		const id = catalogModelId(entry);
		if (id !== undefined && !publicById.has(id)) {
			publicById.set(id, entry);
		}
	}
	const models: SubscriptionCatalogModel[] = [];
	const seen = new Set<string>();
	for (const entry of primary) {
		const id = catalogModelId(entry);
		if (id === undefined || seen.has(id)) {
			continue;
		}
		seen.add(id);
		const merged = mergeEntry(publicById.get(id), entry);
		if (!isOpenKodoChatEntry(merged)) {
			continue;
		}
		models.push({
			id: id,
			upstreamId: id,
			displayName: textOf(merged["name"]) ?? id,
			protocol: openKodoProtocolFromRecord(merged),
			metadata: compact({
				description: localizedText(merged["description"]),
				contextLength:
					numberValue(merged["context_length"]) ??
					numberValue(merged["context_window"]) ??
					numberValue(recordOf(merged["top_provider"])?.["context_length"]) ??
					numberValue(recordOf(merged["limit"])?.["context"]),
				maxOutputTokens:
					numberValue(merged["max_completion_tokens"]) ??
					numberValue(merged["max_output_tokens"]) ??
					numberValue(merged["max_output"]) ??
					numberValue(recordOf(merged["top_provider"])?.["max_completion_tokens"]) ??
					numberValue(recordOf(merged["limit"])?.["output"]),
				inputModalities:
					stringsOf(recordOf(merged["architecture"])?.["input_modalities"]) ??
					stringsOf(merged["input_modalities"] ?? merged["inputModalities"]),
				outputModalities:
					stringsOf(recordOf(merged["architecture"])?.["output_modalities"]) ??
					stringsOf(merged["output_modalities"] ?? merged["outputModes"]),
				reasoningEfforts: reasoningEfforts(merged),
				vendor: textOf(merged["provider"]),
				raw: merged,
			}),
		});
	}
	return models.length === 0 ? builtinCatalogForSource("openkodo") : Object.freeze(models);
}

/**
 * 拉取一个目录 URL 并取出条目数组；任何失败折叠为 undefined。
 * @param url - 目录地址
 * @param apiKey - API key；空串表示公开接口
 * @param fetchImpl - fetch 实现
 */
async function requestCatalogEntries(
	url: string,
	apiKey: string,
	fetchImpl: typeof fetch,
): Promise<readonly Record<string, unknown>[] | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DYNAMIC_CATALOG_TIMEOUT_MS);
	try {
		const response = await fetchImpl(url, {
			method: "GET",
			headers: { Accept: "application/json", ...(apiKey.length > 0 ? { Authorization: `Bearer ${apiKey}` } : {}) },
			signal: controller.signal,
		});
		if (!response.ok) {
			return undefined;
		}
		const payload: unknown = JSON.parse(await response.text());
		const entries = catalogEntries(payload);
		if (entries === undefined) {
			return undefined;
		}
		const records: Record<string, unknown>[] = [];
		for (const entry of entries) {
			const record = recordOf(entry);
			if (record !== null) {
				records.push(record);
			}
		}
		return records;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * OpenKodo 目录条目的模型 ID：公开目录用 `code`，账号目录用 `id`（公开目录的 `id` 是 UUID）。
 * @param record - 目录条目
 */
function catalogModelId(record: Record<string, unknown>): string | undefined {
	return textOf(record["code"]) ?? textOf(record["id"]);
}

/**
 * 合并公开条目与账号条目；账号条目覆盖公开条目的同名字段，空值不覆盖。
 * @param base - 公开目录条目
 * @param overlay - 账号目录条目
 */
function mergeEntry(base: Record<string, unknown> | undefined, overlay: Record<string, unknown>): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...(base ?? {}) };
	for (const [key, value] of Object.entries(overlay)) {
		if (value === null || value === undefined) {
			continue;
		}
		if (typeof value === "string" && value.trim().length === 0) {
			continue;
		}
		merged[key] = value;
	}
	return merged;
}

/**
 * 目录里的多语言描述：优先英文，其次中文，最后取首个非空字符串。
 * @param value - 描述字段
 */
function localizedText(value: unknown): string | undefined {
	const direct = textOf(value);
	if (direct !== undefined) {
		return direct;
	}
	const record = recordOf(value);
	if (record === null) {
		return undefined;
	}
	return textOf(record["en"]) ?? textOf(record["zh"]) ?? textOf(Object.values(record).find((item) => typeof item === "string"));
}

/**
 * 读出模型声明的思考档位：`reasoning.efforts` 优先，其次 `reasoning_efforts`。
 * @param record - 目录条目
 */
function reasoningEfforts(record: Record<string, unknown>): string[] | undefined {
	const reasoning = recordOf(record["reasoning"]);
	return stringsOf(reasoning?.["efforts"]) ?? stringsOf(record["reasoning_efforts"]);
}

/**
 * 执行一次目录拉取。
 * @param request - 来源、key、URL 与 fetch
 * @returns 解析结果；任何失败都折叠为 models: null 与分类原因
 */
async function requestCatalog(request: DynamicCatalogRequest): Promise<DynamicCatalogFetch> {
	const apiKey = request.apiKey.trim();
	if (apiKey.length === 0) {
		return { models: null, error: "缺少 API key" };
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DYNAMIC_CATALOG_TIMEOUT_MS);
	try {
		const response = await request.fetchImpl(request.url, {
			method: "GET",
			headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
			signal: controller.signal,
		});
		if (!response.ok) {
			return { models: null, error: `HTTP ${response.status}` };
		}
		const text = await response.text();
		let payload: unknown;
		try {
			payload = JSON.parse(text) as unknown;
		} catch {
			return { models: null, error: "响应不是合法 JSON" };
		}
		const entries = catalogEntries(payload);
		if (!entries) {
			return { models: null, error: "响应缺少模型列表" };
		}
		return { models: mapDynamicModels(request.source, entries) };
	} catch (error) {
		return { models: null, error: describeError(error) };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 从响应体里取出条目数组。
 *
 * 兼容裸数组、`{data:[...]}`（两家上游的 OpenAI 风格信封）与 `{models:[...]}`。
 * `data` 存在但是空数组是上游的「当前没有模型」，按空目录返回；字段缺失才算信封漂移。
 * @param payload - 已解析的响应体
 * @returns 条目数组；无法识别时为 undefined
 */
function catalogEntries(payload: unknown): unknown[] | undefined {
	if (Array.isArray(payload)) {
		return payload;
	}
	const record = recordOf(payload);
	if (!record) {
		return undefined;
	}
	for (const key of ["data", "models"]) {
		const value = record[key];
		if (Array.isArray(value)) {
			return value;
		}
	}
	return undefined;
}

/**
 * 把上游条目映射成模型列表（按 id 去重，保留首次出现）。
 * @param source - 来源
 * @param entries - 上游条目
 * @returns 冻结的模型列表
 */
function mapDynamicModels(source: DynamicCatalogSource, entries: readonly unknown[]): readonly SubscriptionCatalogModel[] {
	const models: SubscriptionCatalogModel[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		const raw = recordOf(entry);
		if (!raw) {
			continue;
		}
		const id = textOf(raw["id"]) ?? textOf(raw["name"]);
		if (!id || seen.has(id)) {
			continue;
		}
		seen.add(id);
		const protocol = dynamicProtocol(source, id, raw);
		models.push({
			id: id,
			upstreamId: id,
			displayName: textOf(raw["display_name"]) ?? textOf(raw["displayName"]) ?? id,
			...(protocol ? { protocol: protocol } : {}),
			metadata: compact({
				description: textOf(raw["description"]),
				contextLength: numberValue(raw["context_length"]) ?? numberValue(raw["contextLength"]),
				maxOutputTokens: numberValue(raw["max_output_tokens"]) ?? numberValue(raw["maxOutputTokens"]),
				inputModalities: stringsOf(raw["input_modalities"] ?? raw["inputModes"] ?? raw["supportedInputModalities"]),
				outputModalities: stringsOf(raw["output_modalities"] ?? raw["outputModes"] ?? raw["supportedOutputModalities"]),
				thinking: raw["thinking"],
				raw: raw,
			}),
		});
	}
	return Object.freeze(models);
}

/**
 * 解析一个上游模型条目的路由协议。
 *
 * 两家都以条目自身的声明为准：OpenCode Go 读 `recommended_api` / `api`（见
 * {@link openCodeWireProtocol}），CommandCode 读 `supported_endpoints`（见
 * {@link commandCodeWireProtocolFromEntry}）。名称只在条目没声明时兜底——上游会用
 * 400 `Model ... is not available on this endpoint` 拒绝走错端点，按名字猜就必然
 * 在这类条目上失败。
 * @param source - 来源
 * @param id - 上游模型 ID
 * @param entry - 上游条目原始对象
 * @returns 协议提示；没有可承接协议时为 undefined
 */
function dynamicProtocol(source: DynamicCatalogSource, id: string, entry: Record<string, unknown>): SubscriptionWireProtocol | undefined {
	if (source === "commandcode") {
		return commandCodeWireProtocolFromEntry(entry) ?? commandCodeRouteByFamily(id);
	}
	// OpenCode Go：以条目声明的 recommended_api / api 为准，名称前缀只兜底。
	return openCodeWireProtocol(entry) ?? openCodeRouteByFamily(id);
}

/**
 * 是否为普通对象。
 * @param value - 待判定值
 */
function recordOf(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * 非空字符串。
 * @param value - 待判定值
 */
function textOf(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 有限数字（兼容数字字符串）。
 * @param value - 待判定值
 */
function numberValue(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value !== "string" || value.trim() === "") {
		return undefined;
	}
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * 字符串数组。
 * @param value - 待判定值
 */
function stringsOf(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const values = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	return values.length > 0 ? values : undefined;
}

/**
 * 去掉值为 undefined 的字段。
 * @param values - 原始键值
 */
function compact(values: Record<string, unknown>): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(values)) {
		if (value !== undefined) {
			result[key] = value;
		}
	}
	return result;
}

/**
 * 把未知错误转成可展示的原因，不包含请求头或 key。
 * @param error - 捕获到的错误
 */
function describeError(error: unknown): string {
	if (error instanceof Error) {
		if (error.name === "AbortError") {
			return "请求超时";
		}
		return error.message.trim().length > 0 ? error.message : error.name;
	}
	return "网络请求失败";
}
