/**
 * OpenKodo 订阅 Provider 适配器。
 *
 * OpenKodo 把同一份订阅额度暴露成三条兼容面：OpenAI Chat Completions、OpenAI
 * Responses 与 Anthropic Messages。这里按账号目录/公开目录声明的模型能力选择
 * 上游方言（Anthropic 厂商走 Messages，声明了 responses 能力的走 Responses，其余
 * 走 Chat Completions），并负责密钥头、模型 ID 改写与少量请求体兼容修复；跨协议
 * 翻译仍由协议桥完成。
 *
 * 账号身份是 OpenKodo 控制台签发的 API key（`ok_live_…`），不是 OAuth。
 */

import { ApiError } from "../../../core/api/ApiError";
import { getUpstreamModelInfoService } from "../../../types/upstreamModelInfo";
import { createApiKeyAuth } from "../auth/apiKey";
import { catalogForSource, refreshDynamicCatalog } from "../catalog/catalog";
import { OPENKODO_API_BASE } from "../catalog/dynamicCatalog";
import { openKodoProtocolForModel, openKodoProtocolFromRecord } from "../openkodoProtocol";
import { quotaForAccount } from "../quota/quota";
import { normalizeToolNames } from "../toolNames";
import type {
	SubscriptionAccount,
	SubscriptionCatalogModel,
	SubscriptionDialect,
	SubscriptionOperation,
	SubscriptionProviderAdapter,
	SubscriptionQuotaSnapshot,
	SubscriptionRequestContext,
	SubscriptionSource,
	SubscriptionUpstreamContext,
	SubscriptionUpstreamPlan,
	SubscriptionWireProtocol,
} from "../types";
import type { SubscriptionProviderDependencies } from "./types";
import { JSON_HEADERS, SSE_HEADERS, asBodyRecord, asString, joinUrl, jsonPlan } from "./shared";
import { providerDialect } from "./dialects";

/** 账号来源。 */
export const OPENKODO_SOURCE: SubscriptionSource = "openkodo";

/** 展示名。 */
export const OPENKODO_DISPLAY_NAME = "OpenKodo";

/** Anthropic Messages 兼容端点要求的版本头。 */
const ANTHROPIC_VERSION = "2023-06-01";

/** Messages 路由缺失 `max_tokens` 时的缺省值。 */
const DEFAULT_CLAUDE_MAX_TOKENS = 4096;

/** 三条上游路由（基址已包含 `/v1`）。 */
type OpenKodoRoute = "chat" | "messages" | "responses";

/** 路由到上游端点路径。 */
const ROUTE_ENDPOINTS: Readonly<Record<OpenKodoRoute, string>> = {
	chat: "/chat/completions",
	messages: "/messages",
	responses: "/responses",
};

/** 本适配器承接的对话操作。 */
const SUPPORTED_OPERATIONS: ReadonlySet<SubscriptionOperation> = new Set(["chat", "messages", "responses"]);

/** 429 里表示套餐额度窗口耗尽的错误码；并发/普通限流仍按 rate_limit 处理。 */
const QUOTA_ERROR_CODE_MARKERS: readonly string[] = ["credit_limit", "credit limit", "monthly_limit", "usage_limit", "monthly_credit"];

/**
 * 创建 OpenKodo 适配器。
 * @param dependencies - 账号仓库与可注入的 fetch
 * @returns 适配器实例
 */
export function createOpenKodoProvider(dependencies: SubscriptionProviderDependencies): SubscriptionProviderAdapter {
	const auth = createApiKeyAuth(OPENKODO_SOURCE);
	const fetchImpl = dependencies.fetch ?? fetch;

	/**
	 * 该操作/模型是否由本适配器承接。
	 *
	 * 模型存在性与套餐资格交给上游目录和上游请求判断：不能因冷启动时元信息还没到
	 * 就把一个刚上架或目录里还没缓存到的模型判成不支持，那会让整条部署冷却。
	 * @param operation - 端点操作
	 * @param model - 请求模型
	 */
	function supports(operation: SubscriptionOperation, model: string): boolean {
		return SUPPORTED_OPERATIONS.has(operation) && bareModelId(model).length > 0;
	}

	/**
	 * 选择该模型当前应使用的上游协议。
	 *
	 * 上游元信息（来自公开目录）是权威：Anthropic 厂商走 Messages，声明了 responses
	 * 能力的走 Responses，其余走 Chat Completions。目录还没到时才按模型前缀兜底。
	 * @param model - 请求模型
	 */
	function protocolForModel(model: string): SubscriptionWireProtocol {
		const bare = bareModelId(model);
		const record = getUpstreamModelInfoService()?.record(OPENKODO_SOURCE, bare);
		const declared = record?.metadata?.protocol ?? (record ? protocolFromRaw(record.raw) : undefined);
		if (declared === "chat" || declared === "messages" || declared === "responses") {
			return declared;
		}
		return openKodoProtocolForModel(bare);
	}

	/**
	 * 选择方言。
	 * @param context - 请求上下文
	 * @throws ApiError 当前上游协议不在本适配器支持范围时抛出
	 */
	function route(context: SubscriptionRequestContext): SubscriptionDialect {
		const protocol = protocolForModel(context.model);
		if (protocol !== "chat" && protocol !== "messages" && protocol !== "responses") {
			throw ApiError.badRequest(`${OPENKODO_DISPLAY_NAME} 不支持该协议：${protocol}`);
		}
		return providerDialect(OPENKODO_SOURCE, protocol);
	}

	/**
	 * 去掉公开模型 ID 上的 `openkodo/` 前缀。
	 * @param model - 公开模型 ID
	 */
	function resolveModel(model: string): string {
		return bareModelId(model);
	}

	/**
	 * 构造上游请求。
	 * @param context - 已翻译的上游请求上下文
	 */
	async function build(context: SubscriptionUpstreamContext): Promise<SubscriptionUpstreamPlan> {
		const route = routeOfWireProtocol(context.upstream);
		const upstreamModel = bareModelId(context.model);
		const body = asBodyRecord(context.upstreamBody);
		let upstreamBody: Record<string, unknown>;
		if (route === "chat") {
			upstreamBody = normalizeChatBody(body, upstreamModel);
		} else if (route === "messages") {
			upstreamBody = normalizeMessagesBody(body, upstreamModel);
		} else {
			upstreamBody = { ...body, model: upstreamModel };
		}
		const toolNames = normalizeToolNames(upstreamBody);
		const plan = jsonPlan(
			joinUrl(OPENKODO_API_BASE, ROUTE_ENDPOINTS[route]),
			upstreamHeaders(context, route),
			upstreamBody,
			upstreamModel,
			context.stream,
			route,
		);
		return toolNames === undefined ? plan : { ...plan, toolNames: toolNames };
	}

	/**
	 * 拉取模型目录。
	 *
	 * 优先用可用账号的 key 拉取账号目录并与公开目录合并；没有账号或账号目录全部
	 * 失败时退回公开目录（仍含协议与价格元信息）；都失败才用内置回退项。
	 */
	async function catalog(): Promise<readonly SubscriptionCatalogModel[]> {
		const fallback = catalogForSource(OPENKODO_SOURCE);
		let accounts: readonly SubscriptionAccount[];
		try {
			accounts = await dependencies.accounts.list(OPENKODO_SOURCE);
		} catch {
			return fallback;
		}
		for (const account of accounts) {
			if (account.disabled) {
				continue;
			}
			const apiKey = asString(account.raw["api_key"]);
			if (apiKey === undefined) {
				continue;
			}
			try {
				const models = await refreshDynamicCatalog(OPENKODO_SOURCE, apiKey, fetchImpl);
				if (models !== fallback) {
					return models;
				}
			} catch {
				// 单个账号失败时继续尝试下一个可用账号。
			}
		}
		try {
			const models = await refreshDynamicCatalog(OPENKODO_SOURCE, "", fetchImpl);
			if (models !== fallback) {
				return models;
			}
		} catch {
			// 公开目录不可用时退回内置项，保证目录接口仍有一个可展示项。
		}
		return fallback;
	}

	/**
	 * 查询一个账号的额度。
	 * @param account - 选中账号
	 */
	async function quota(account: SubscriptionAccount): Promise<SubscriptionQuotaSnapshot> {
		const credential = await auth.ensureCredential(account);
		const snapshot = await quotaForAccount(OPENKODO_SOURCE, account, credential, fetchImpl);
		const windows = snapshot.windows.map((window) => ({
			name: window.label.length > 0 ? window.label : window.id,
			...(window.remaining_percent === null ? {} : { remainingFraction: Math.max(0, Math.min(1, window.remaining_percent / 100)) }),
			...(window.resets_at === null ? {} : { resetTime: window.resets_at }),
			raw: {
				id: window.id,
				used_percent: window.used_percent,
				remaining_percent: window.remaining_percent,
				resets_at: window.resets_at,
			},
		}));
		return {
			...(snapshot.plan === null ? {} : { plan: snapshot.plan }),
			...(snapshot.email ? { email: snapshot.email } : {}),
			windows: windows,
			fetchedAt: snapshot.fetched_at,
		};
	}

	/**
	 * 按 OpenKodo 自己的错误码区分套餐窗口耗尽与普通限流。
	 *
	 * 文档列出 429 `five_hour_credit_limit` / `weekly_credit_limit`：这类失败冷却
	 * 整账号并等待窗口重置；并发限制与普通限流仍回落到 `rate_limit`。
	 * @param status - 上游状态码
	 * @param body - 已解析的错误体
	 */
	function classifyFailure(status: number, body: unknown): "quota" | undefined {
		if (status !== 429) {
			return undefined;
		}
		const text = errorCodeText(body).toLowerCase();
		if (text.length === 0) {
			return undefined;
		}
		return QUOTA_ERROR_CODE_MARKERS.some((marker) => text.includes(marker)) ? "quota" : undefined;
	}

	return {
		source: OPENKODO_SOURCE,
		displayName: OPENKODO_DISPLAY_NAME,
		auth: auth,
		supports: supports,
		route: route,
		resolveModel: resolveModel,
		build: build,
		catalog: catalog,
		quota: quota,
		classifyFailure: classifyFailure,
	};
}

/**
 * 去掉公开模型 ID 上的 `openkodo/` 前缀。
 * @param model - 模型 ID
 * @returns 上游模型 ID
 */
function bareModelId(model: string): string {
	const trimmed = model.trim();
	const separator = trimmed.indexOf("/");
	if (separator > 0 && trimmed.slice(0, separator).toLowerCase() === OPENKODO_SOURCE) {
		return trimmed.slice(separator + 1).trim();
	}
	return trimmed;
}

/**
 * 把元信息记录里保存的原始条目映射成协议；没有原始条目时返回 undefined。
 * @param raw - 上游原始条目（精简版）
 */
function protocolFromRaw(raw: unknown): SubscriptionWireProtocol | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return undefined;
	}
	return openKodoProtocolFromRecord(raw as Record<string, unknown>);
}

/**
 * 判断上游协议是否是本适配器认识的对话协议。
 * @param protocol - 上游协议
 * @throws ApiError 协议不是 chat/messages/responses 时抛出
 */
function routeOfWireProtocol(protocol: SubscriptionWireProtocol): OpenKodoRoute {
	if (protocol === "chat" || protocol === "messages" || protocol === "responses") {
		return protocol;
	}
	throw ApiError.badRequest(`${OPENKODO_DISPLAY_NAME} 不支持上游协议：${protocol}`);
}

/**
 * 构造上游请求头。
 *
 * 三条兼容面都接受 `Authorization: Bearer`；Messages 面额外要求 Anthropic 版本头。
 * @param context - 上游请求上下文
 * @param route - 上游路由
 */
function upstreamHeaders(context: SubscriptionUpstreamContext, route: OpenKodoRoute): Record<string, string> {
	const headers: Record<string, string> = context.stream ? { ...SSE_HEADERS } : { ...JSON_HEADERS };
	headers["Authorization"] = `Bearer ${context.credential}`;
	if (route === "messages") {
		headers["anthropic-version"] = ANTHROPIC_VERSION;
	}
	return headers;
}

/**
 * Chat 路由的请求体修复：developer 角色改为 system（OpenKodo 的上游不接受该角色）。
 * @param body - 已翻译的请求体
 * @param upstreamModel - 上游模型 ID
 */
function normalizeChatBody(body: Record<string, unknown>, upstreamModel: string): Record<string, unknown> {
	const next: Record<string, unknown> = { ...body, model: upstreamModel };
	const messages = next["messages"];
	if (Array.isArray(messages)) {
		next["messages"] = messages.map((message) => {
			if (message === null || typeof message !== "object" || Array.isArray(message)) {
				return message;
			}
			const record = message as Record<string, unknown>;
			return record["role"] === "developer" ? { ...record, role: "system" } : message;
		});
	}
	return next;
}

/**
 * Messages 路由的请求体修复：补齐 Anthropic 端点必填的 `max_tokens`。
 * @param body - 已翻译的请求体
 * @param upstreamModel - 上游模型 ID
 */
function normalizeMessagesBody(body: Record<string, unknown>, upstreamModel: string): Record<string, unknown> {
	const next: Record<string, unknown> = { ...body, model: upstreamModel };
	const maxTokens = next["max_tokens"];
	if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) {
		next["max_tokens"] = DEFAULT_CLAUDE_MAX_TOKENS;
	}
	return next;
}

/**
 * 取出错误体里的错误码/类型文本，供 429 分类判断。
 * @param body - 已解析的错误体
 */
function errorCodeText(body: unknown): string {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		return "";
	}
	const record = body as Record<string, unknown>;
	const error = record["error"];
	if (error !== null && typeof error === "object" && !Array.isArray(error)) {
		const nested = error as Record<string, unknown>;
		return [nested["code"], nested["type"], nested["message"]].filter((value): value is string => typeof value === "string").join(" ");
	}
	return [record["code"], record["type"], record["message"]].filter((value): value is string => typeof value === "string").join(" ");
}
