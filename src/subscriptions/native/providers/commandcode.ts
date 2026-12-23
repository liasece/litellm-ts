/**
 * CommandCode 订阅 Provider 适配器。
 *
 * 取代原 Go 插件 `commandcode-go-cliproxyapi`：账号仍是 auth JSON 里的 API key，
 * 上游是 CommandCode 的 Provider API（`https://api.commandcode.ai/provider/v1`）。
 * 适配器只负责「上游怎么说话」——路由、URL、请求头、会话亲和、工具命名空间与
 * reasoning 的线上形态；账号选择、凭据刷新、协议转换与 HTTP 调用由 bridge 完成。
 *
 * 上游端点由模型自己的 `supported_endpoints` 决定，与入口协议无关（入口只影响协议
 * 转换）。目录里仅 chat 的条目占 20/118，例如 `stealth/crux-alpha:free` 只声明
 * `/chat/completions`；按模型名猜成 responses 会被上游 400
 * `Model ... is not available on this endpoint` 拒绝。没有声明时才回到名称兜底：
 *
 * | 入口协议 | Claude 模型（无声明） | 其余模型（无声明） |
 * | --- | --- | --- |
 * | chat | /messages | /responses |
 * | messages | /messages | /responses |
 * | responses | /messages | /responses |
 *
 * 上游 `/responses` 原样承载 Responses 的 `namespace` 工具与思考摘要，因此落到
 * `/responses` 时不需要工具拍平；落到 `/chat/completions` 时（上游只声明了 chat）
 * 才拍平成 `<namespace>__<name>` 并在响应里还原，规则与 LiteLLM 的 Responses
 * 兼容层一致。
 */

import { ApiError } from "../../../core/api/ApiError";
import type { CliProxyAccountQuota, CliProxyQuotaWindow } from "../../../cliproxy/CliProxyTypes";
import type { SubscriptionFailureKind } from "../../../shared/SubscriptionFailure";
import { getUpstreamModelInfoService } from "../../../types/upstreamModelInfo";
import type { SubscriptionAccountStore } from "../accountStore";
import { createApiKeyAuth } from "../auth/apiKey";
import { catalogForSource, refreshDynamicCatalog } from "../catalog/catalog";
import { commandCodeWireProtocolFromEntry } from "../commandcodeEndpoints";
import { quotaForAccount } from "../quota/quota";
import type {
	SubscriptionAccount,
	SubscriptionAuthHandler,
	SubscriptionCatalogModel,
	SubscriptionDialect,
	SubscriptionOperation,
	SubscriptionProviderAdapter,
	SubscriptionQuotaSnapshot,
	SubscriptionQuotaWindow,
	SubscriptionRequestContext,
	SubscriptionSource,
	SubscriptionUpstreamContext,
	SubscriptionUpstreamPlan,
	SubscriptionWireProtocol,
} from "../types";
import {
	COMMANDCODE_ANTHROPIC_VERSION,
	COMMANDCODE_BASE_URL,
	COMMANDCODE_ENDPOINT_PATHS,
	COMMANDCODE_PUBLIC_PREFIX,
	COMMANDCODE_SESSION_HEADER,
	appendFlattenedNamespaceTools,
	applyChatToolNamespaces,
	assertMessagesCompatibleTools,
	backfillChatReasoning,
	commandCodeRouteForModel,
	commandCodeSessionValue,
	commandCodeToolNamespaces,
	isCommandCodeRoute,
	restoreResponsesEventNamespaces,
	restoreResponsesToolNamespaces,
	stripMalformedThinking,
} from "./commandcodeProtocol";
import { prepareCommandCodeResponsesBody, restoreCommandCodeResponsesBody, restoreCommandCodeResponsesEvent } from "./commandcodeResponses";
import type { SubscriptionProviderDependencies } from "./types";
import { JSON_HEADERS, SSE_HEADERS, asBodyRecord, joinUrl, jsonPlan } from "./shared";
import { providerDialect, type SubscriptionDialectHooks } from "./dialects";
import type { ResponseToolRegistry } from "./opencodeResponses";

/** 账号来源。 */
export const COMMANDCODE_SOURCE: SubscriptionSource = "commandcode";

/** 展示名。 */
export const COMMANDCODE_DISPLAY_NAME = "CommandCode";

/** 已为原生 Responses 请求建档的 CommandCode 工具登记表。 */
const responseRegistries = new WeakMap<Record<string, unknown>, ResponseToolRegistry>();

/**
 * 把 0..100 的百分比钳到 0..1 的比例。
 * @param percent - 剩余百分比
 */
function fractionOf(percent: number): number {
	return Math.min(1, Math.max(0, percent / 100));
}

/**
 * 把一个额度窗口映射成订阅快照窗口。
 * @param window - CLIProxy 归一化窗口
 */
function quotaWindowOf(window: CliProxyQuotaWindow): SubscriptionQuotaWindow {
	const remaining = window.remaining_percent;
	return {
		name: window.label.length > 0 ? window.label : window.id,
		...(typeof remaining === "number" && Number.isFinite(remaining) ? { remainingFraction: fractionOf(remaining) } : {}),
		...(window.resets_at ? { resetTime: window.resets_at } : {}),
		raw: {
			id: window.id,
			label: window.label,
			usedPercent: window.used_percent,
			remainingPercent: window.remaining_percent,
			resetsAt: window.resets_at,
		},
	};
}

/**
 * 把 `quotaForAccount` 的结果映射成适配器快照。
 * @param quota - CLIProxy 归一化额度
 */
function quotaSnapshotOf(quota: CliProxyAccountQuota): SubscriptionQuotaSnapshot {
	const windows = quota.windows.map(quotaWindowOf);
	const balances: Record<string, number> = {};
	for (const balance of quota.balances) {
		const remaining = balance.limit - balance.used;
		balances[balance.label] = Number.isFinite(remaining) ? Math.max(0, remaining) : balance.limit;
	}
	return {
		...(quota.plan !== null && quota.plan.length > 0 ? { plan: quota.plan } : {}),
		...(quota.subscription_expires_at ? { expiresAt: quota.subscription_expires_at } : {}),
		...(quota.subscription_state ? { subscriptionState: quota.subscription_state } : {}),
		...(Object.keys(balances).length > 0 ? { balances: balances } : {}),
		...(windows.length > 0 ? { windows: windows } : {}),
		// whoami 是 CommandCode 唯一能给出账号身份的地方；丢掉它，Usage 只能显示
		// 管理员填的默认 label（多个账号都会变成 commandcode/CommandCode）。
		...(quota.email ? { email: quota.email } : {}),
		fetchedAt: quota.fetched_at,
	};
}

/**
 * 构造上游请求头。
 *
 * 鉴权方式随路由不同（插件 `upstreamAuthHeaders`）：`/messages` 是 Anthropic 风格
 * 的 `x-api-key` + `anthropic-version`，`/chat/completions` 与 `/responses` 是
 * OpenAI 风格的 `Authorization: Bearer`。三条路由都带 Provider API 必需的会话 ID 头。
 * @param route - 上游协议
 * @param credential - API key
 * @param sessionKey - bridge 计算的会话亲和键
 * @param stream - 是否流式
 */
function commandCodeHeaders(
	route: SubscriptionWireProtocol,
	credential: string,
	sessionKey: string,
	stream: boolean,
): Record<string, string> {
	const headers: Record<string, string> = {
		...(stream ? SSE_HEADERS : JSON_HEADERS),
		[COMMANDCODE_SESSION_HEADER]: commandCodeSessionValue(sessionKey),
	};
	if (route === "messages") {
		headers["x-api-key"] = credential;
		headers["anthropic-version"] = COMMANDCODE_ANTHROPIC_VERSION;
	} else {
		headers["Authorization"] = `Bearer ${credential}`;
	}
	return headers;
}

/**
 * 把 CommandCode 的结构化错误体翻译成语义类别。
 *
 * 它的上游使用 OpenAI 风格的 `{ error: { type, code, message } }`：免费模型窗口结束
 * 返回 403 + permission_error + FORBIDDEN，凭据并没有失效。只认 type/code，不匹配
 * 会变化的错误文案；没有可识别字段时返回 undefined，让桥接层按状态码兜底。
 * @param status - 上游状态码
 * @param body - 已解析的错误体
 */
function commandCodeFailureKind(status: number, body: unknown): SubscriptionFailureKind | undefined {
	if (status < 400 || body === null || typeof body !== "object" || Array.isArray(body)) {
		return undefined;
	}
	const error = (body as Record<string, unknown>)["error"];
	if (error === null || typeof error !== "object" || Array.isArray(error)) {
		return undefined;
	}
	const record = error as Record<string, unknown>;
	const type = typeof record["type"] === "string" ? record["type"].toLowerCase() : "";
	const code = typeof record["code"] === "string" ? record["code"].toLowerCase() : "";
	if (type === "insufficient_quota" || code === "insufficient_quota") {
		return "quota";
	}
	if (type === "permission_error") {
		return "permission";
	}
	if (type === "authentication_error") {
		return "credential";
	}
	if (type === "rate_limit_error" || code === "rate_limit_exceeded") {
		return "rate_limit";
	}
	if (type === "invalid_request_error") {
		return "request";
	}
	if (type === "server_error" || type === "overloaded_error") {
		return "upstream";
	}
	return undefined;
}

/**
 * 选择模型的实际上游协议。
 *
 * 上游 `/models` 每个条目自带 `supported_endpoints`，元信息服务把归一化后的结论
 * 缓存在 `metadata.protocol`。有声明时以它为准：`stealth/crux-alpha:free` 只声明
 * `/chat/completions`，按名字推成 `/responses` 会被上游 400
 * `Model ... is not available on this endpoint` 拒绝。没有声明时（冷启动、目录刷新
 * 失败、升级前落库的老记录）才回到名称兜底，避免把上游新上架、没有已知家族前缀的
 * 模型判成不支持。
 *
 * 老缓存不能只靠 `metadata.protocol`：解析器加上这个字段之前落库的记录里没有它，
 * 而 TTL 是 4 小时。所以像 OpenCode Go 一样再读一次记录里的原始条目
 * （`raw.supported_endpoints`），让新代码在旧缓存上立刻生效，不必等刷新或清库。
 * @param model - 请求模型（可带 `commandcode/` 前缀）
 */
function commandCodeRouteFromCatalog(model: string): SubscriptionWireProtocol {
	const trimmed = model.trim();
	const bare = trimmed.toLowerCase().startsWith(COMMANDCODE_PUBLIC_PREFIX)
		? trimmed.slice(COMMANDCODE_PUBLIC_PREFIX.length).trim()
		: trimmed;
	const record = getUpstreamModelInfoService()?.record(COMMANDCODE_SOURCE, bare);
	const declared = record?.metadata?.protocol ?? commandCodeWireProtocolFromEntry(record?.raw);
	if (declared === "chat" || declared === "messages" || declared === "responses") {
		return declared;
	}
	return commandCodeRouteForModel(model);
}

/**
 * CommandCode 适配器实现。
 */
class CommandCodeProvider implements SubscriptionProviderAdapter {
	/** 账号来源。 */
	readonly source: SubscriptionSource = COMMANDCODE_SOURCE;

	/** 展示名。 */
	readonly displayName: string = COMMANDCODE_DISPLAY_NAME;

	/** 静态 API key 鉴权。 */
	readonly auth: SubscriptionAuthHandler;

	private readonly _accounts: SubscriptionAccountStore;

	private readonly _fetch: typeof fetch | undefined;

	constructor(dependencies: SubscriptionProviderDependencies) {
		this._accounts = dependencies.accounts;
		this._fetch = dependencies.fetch;
		this.auth = createApiKeyAuth(COMMANDCODE_SOURCE);
	}

	/**
	 * 判断某操作能否由 CommandCode 承接。
	 *
	 * 插件只为 `executor.execute`/`execute_stream` 注册了实现：对话三协议可用，
	 * `count_tokens` 与图片等 passthrough HTTP 端点明确返回 unsupported；compact
	 * 在上游没有对应端点（Codex 的 `/responses/compact` 属于另一来源），这里一并拒绝。
	 * @param operation - 端点操作
	 * @param model - 请求模型
	 */
	supports(operation: SubscriptionOperation, model: string): boolean {
		if (model.trim().length === 0) {
			return false;
		}
		switch (operation) {
			case "chat":
			case "messages":
			case "responses":
				return true;
			default:
				return false;
		}
	}

	/**
	 * 选择上游协议。
	 *
	 * 优先按上游目录声明的 `supported_endpoints`：`stealth/crux-alpha:free` 这类条目
	 * 只声明 `/chat/completions`，按名字推成 `/responses` 会被上游 400
	 * `Model ... is not available on this endpoint` 拒绝。没有声明时（冷启动、目录
	 * 刷新失败、老缓存）才回到「Claude 走 messages、其余 responses」的名称兜底。
	 * @param context - 请求上下文
	 */
	route(context: SubscriptionRequestContext): SubscriptionDialect {
		return providerDialect("commandcode", commandCodeRouteFromCatalog(context.model), COMMANDCODE_DIALECT_HOOKS);
	}

	/**
	 * 按 CommandCode 的 error.type/code 判定失败语义。
	 * @param status - 上游状态码
	 * @param body - 已解析的错误体
	 */
	classifyFailure(status: number, body: unknown): SubscriptionFailureKind | undefined {
		return commandCodeFailureKind(status, body);
	}

	/**
	 * 把公开模型 ID 还原成上游 ID（去掉 `commandcode/` 前缀）。
	 * @param model - 请求模型
	 */
	resolveModel(model: string): string {
		const trimmed = model.trim();
		const path = trimmed.toLowerCase();
		if (path.startsWith(COMMANDCODE_PUBLIC_PREFIX)) {
			return trimmed.slice(COMMANDCODE_PUBLIC_PREFIX.length).trim();
		}
		return trimmed;
	}

	/**
	 * 构造上游请求。
	 * @param context - 已选定账号与上游协议的执行上下文
	 */
	async build(context: SubscriptionUpstreamContext): Promise<SubscriptionUpstreamPlan> {
		if (context.rawBody !== undefined) {
			throw ApiError.badRequest("CommandCode 只接受 JSON 请求体");
		}
		const credential = context.credential.trim();
		if (credential.length === 0) {
			throw ApiError.unauthorized("CommandCode 账号缺少 API key");
		}
		const upstream = context.upstream;
		if (!isCommandCodeRoute(upstream)) {
			throw ApiError.badRequest(`CommandCode 不支持的上游协议：${upstream}`);
		}
		const model = this.resolveModel(context.model);
		if (model.length === 0) {
			throw ApiError.badRequest("CommandCode 请求缺少模型");
		}
		let body = asBodyRecord(context.upstreamBody);
		body["model"] = model;
		if (context.stream) {
			body["stream"] = true;
		} else {
			delete body["stream"];
		}
		if (upstream === "chat") {
			// DeepSeek 系模型会因为 `thinking` 缺少字符串 type 报错；chat 端点也
			// 只能承载 function 工具。协议转换会丢掉 namespace 声明，这里按客户端
			// 原始请求体补齐拍平后的函数声明。
			stripMalformedThinking(body);
			body = applyChatToolNamespaces(body);
			body = appendFlattenedNamespaceTools(body, context.body);
		} else if (upstream === "messages") {
			// Claude 模型固定走 /messages，而该端点没有 namespace 工具形态。
			assertMessagesCompatibleTools(context.body);
		} else if (upstream === "responses" && context.inbound === "responses") {
			// Codex 的 additional_tools 与 custom 工具会在原生 Responses 路由上被
			// upstream 拒绝；只对这类请求做最小改写，其他 Responses 请求保持原样。
			const prepared = prepareCommandCodeResponsesBody(body);
			body = prepared.body;
			responseRegistries.set(context.body, prepared.registry);
		}
		if (upstream !== "responses") {
			responseRegistries.delete(context.body);
		}
		const path = COMMANDCODE_ENDPOINT_PATHS[upstream];
		return jsonPlan(
			joinUrl(COMMANDCODE_BASE_URL, path),
			commandCodeHeaders(upstream, credential, context.sessionKey, context.stream),
			body,
			model,
			context.stream,
			upstream,
		);
	}

	/**
	 * 读取模型目录：优先用第一个可用账号的 key 拉上游 `/models`，失败回退内置目录。
	 */
	async catalog(): Promise<readonly SubscriptionCatalogModel[]> {
		const accounts = (await this._accounts.list(COMMANDCODE_SOURCE)).filter((account) => !account.disabled);
		if (accounts.length === 0) {
			return catalogForSource(COMMANDCODE_SOURCE);
		}
		const credential = await this._firstCredential(accounts);
		if (credential === undefined) {
			return catalogForSource(COMMANDCODE_SOURCE);
		}
		try {
			return await refreshDynamicCatalog(COMMANDCODE_SOURCE, credential, this._fetch);
		} catch {
			// 目录属于展示信息：刷新失败时仍要给出内置回退项。
			return catalogForSource(COMMANDCODE_SOURCE);
		}
	}

	/**
	 * 查询账号额度。
	 * @param account - 账号
	 */
	async quota(account: SubscriptionAccount): Promise<SubscriptionQuotaSnapshot> {
		const credential = await this.auth.ensureCredential(account);
		const quota = await quotaForAccount(COMMANDCODE_SOURCE, account, credential, this._fetch);
		return quotaSnapshotOf(quota);
	}

	/**
	 * 取第一个能读出凭据的账号 key。
	 * @param accounts - 已过滤掉禁用账号的列表
	 */
	private async _firstCredential(accounts: readonly SubscriptionAccount[]): Promise<string | undefined> {
		for (const account of accounts) {
			try {
				const credential = (await this.auth.ensureCredential(account)).trim();
				if (credential.length > 0) {
					return credential;
				}
			} catch {
				// 缺少 key 的账号跳过，交给下一个；全部失败时回退内置目录。
			}
		}
		return undefined;
	}
}

/**
 * CommandCode 的响应方向特化。
 *
 * 供应商把思考文本放在自己的字段上，而 namespace 工具在请求方向被拍平过，
 * 所以响应要做两件事：上游来的报文先补 `reasoning_content`，翻译回入口协议后
 * 再还原 namespace。非流式与流式各用一个钩子，共用同一套还原函数。
 */
const COMMANDCODE_DIALECT_HOOKS: SubscriptionDialectHooks = {
	/**
	 * 上游响应：把思考文本补齐到 `reasoning_content`，并恢复 custom / namespace。
	 * @param context - 请求上下文
	 * @param body - 上游响应体
	 */
	unwrapResponse: (context: SubscriptionRequestContext, body: Record<string, unknown>): Record<string, unknown> => {
		let result = backfillChatReasoning(body) ?? body;
		const registry = context.inbound === "responses" ? responseRegistries.get(context.body) : undefined;
		if (registry !== undefined && registry.identities.size > 0) {
			result = restoreCommandCodeResponsesBody(registry, result);
		}
		return result;
	},
	/**
	 * 上游 SSE 事件：补思考文本，并恢复 custom / namespace 形状。
	 * @param context - 请求上下文
	 * @param event - 上游事件载荷
	 */
	unwrapEvent: (context: SubscriptionRequestContext, event: Record<string, unknown>): Record<string, unknown> | null => {
		const result = backfillChatReasoning(event) ?? event;
		const registry = context.inbound === "responses" ? responseRegistries.get(context.body) : undefined;
		if (registry !== undefined && registry.identities.size > 0) {
			return restoreCommandCodeResponsesEvent(registry, result);
		}
		return result;
	},
	/**
	 * 入口协议响应：还原被拍平的 namespace 工具，并补齐 chat 的思考字段。
	 * @param context - 请求上下文
	 * @param body - 已翻译回入口协议的响应体
	 */
	patchResponse: (context: SubscriptionRequestContext, body: Record<string, unknown>): Record<string, unknown> => {
		let result = body;
		if (context.inbound === "chat") {
			result = backfillChatReasoning(result) ?? result;
		}
		if (context.inbound === "responses") {
			result = restoreResponsesToolNamespaces(result, commandCodeToolNamespaces(context.body)) ?? result;
		}
		return result;
	},
	/**
	 * 入口协议流式事件：`function_call` 输出项还原 namespace。
	 * @param context - 请求上下文
	 * @param event - 已翻译回入口协议的事件载荷
	 */
	patchEvent: (context: SubscriptionRequestContext, event: Record<string, unknown>): Record<string, unknown> => {
		let result = event;
		if (context.inbound === "chat") {
			result = backfillChatReasoning(result) ?? result;
		}
		if (context.inbound === "responses") {
			result = restoreResponsesEventNamespaces(result, commandCodeToolNamespaces(context.body)) ?? result;
		}
		return result;
	},
};

/**
 * 创建 CommandCode 适配器。
 * @param dependencies - 账号仓库与可注入的 fetch
 */
export function createCommandCodeProvider(dependencies: SubscriptionProviderDependencies): SubscriptionProviderAdapter {
	return new CommandCodeProvider(dependencies);
}
