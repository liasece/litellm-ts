/**
 * DevEco Code（华为）订阅 Provider 适配器。
 *
 * 上游是华为 DevEco Code 的 OpenAI 兼容网关：流式走
 * `/sse/codeGenie/maas/v2/chat/completions`，非流式走
 * `/sse/codeGenie/maas/v2/no-stream/chat/completions`，两者靠路径和 `Accept`
 * 区分，不能混用。这里负责华为特有的凭据头、会话/任务 ID、思考开关、账号级模型
 * 白名单、额度查询，以及响应结束后的 `exitSessionQueue`。
 *
 * 模型目录是账号级的，而且上游对未知模型会静默回落到 `deepseek-v4-flash`。所以
 * 请求前必须按当前账号的目录校验模型，不能把「模型是否存在」交给上游判断。
 */

import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "../../../core/api/ApiError";
import { createDevecoAuth } from "../auth/deveco";
import {
	DEVECO_CLIENT_VERSION,
	DEVECO_FALLBACK_MODELS,
	DEVECO_STUDIO_BASE,
	devecoCatalogModels,
	fetchDevecoModelConfig,
	type DevecoModelEntry,
} from "../catalog/devecoCatalog";
import { sanitizeHeaderValue, sessionKeyValue } from "../session";
import type {
	SubscriptionAccount,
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
} from "../types";
import type { SubscriptionProviderDependencies } from "./types";
import { JSON_HEADERS, SSE_HEADERS, asBodyRecord, asString, joinUrl, jsonPlan } from "./shared";
import { providerDialect } from "./dialects";

/** 账号来源。 */
export const DEVECO_SOURCE: SubscriptionSource = "deveco";

/** 展示名。 */
export const DEVECO_DISPLAY_NAME = "DevEco Code";

/** 流式对话端点。 */
const DEVECO_CHAT_PATH = "/sse/codeGenie/maas/v2/chat/completions";

/** 非流式对话端点。 */
const DEVECO_NO_STREAM_PATH = "/sse/codeGenie/maas/v2/no-stream/chat/completions";

/** 退出上游队列端点。 */
const DEVECO_EXIT_QUEUE_PATH = "/sse/codeGenie/exitSessionQueue";

/** 额度查询端点（积分未开通时使用）。 */
const DEVECO_USAGE_QUOTA_PATH = "/sse/codeGenie/queryUsageQuota";

/** 积分查询端点。 */
const DEVECO_CREDIT_PATH = "/codeGenie/credit/query";

/** 目录缓存时间；与 DevEco Code 自己的 10 分钟缓存一致。 */
const CATALOG_TTL_MS = 10 * 60 * 1000;

/** 额度查询超时。 */
const QUOTA_TIMEOUT_MS = 15_000;

/** 退出队列超时；失败不影响已经完成的对话。 */
const EXIT_QUEUE_TIMEOUT_MS = 5_000;

/** 支持的操作；DevEco 没有图片、语音或 token 计数端点。 */
const SUPPORTED_OPERATIONS: ReadonlySet<SubscriptionOperation> = new Set(["chat", "messages", "responses", "completions"]);

/** 上游 ID 的规范形状：`ses_`/`msg_` + 12 位十六进制 + 14 位 base62。 */
const DEVECO_ID_SHAPE = /^(?:ses|msg)_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

/** base62 字母表，与 DevEco Code 的 ID 生成器一致。 */
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** 一个账号的目录缓存。 */
interface CatalogCache {
	/** 目录条目。 */
	readonly entries: readonly DevecoModelEntry[];
	/** 抓取时间（毫秒）。 */
	readonly fetchedAt: number;
}

/** 构造上游对话请求所需的会话事实。 */
interface DevecoChatContext {
	/** 会话 ID（30 字符）。 */
	readonly sessionId: string;
	/** 任务 ID（30 字符）。 */
	readonly taskId: string;
	/** 会话级 Chat-Id（32 位小写十六进制）。 */
	readonly chatId: string;
}

/**
 * 创建 DevEco Code 适配器。
 * @param dependencies - 账号仓库与可注入的 fetch
 */
export function createDevecoProvider(dependencies: SubscriptionProviderDependencies): SubscriptionProviderAdapter {
	const auth = createDevecoAuth({ accounts: dependencies.accounts, ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}) });
	const fetchImpl = dependencies.fetch ?? fetch;
	const catalogCache = new Map<string, CatalogCache>();

	/**
	 * 拉取并缓存一个账号的目录；失败时返回该账号的旧缓存。
	 * @param account - 选中账号
	 * @param accessToken - 当前 access token
	 * @param force - 忽略 TTL
	 */
	async function catalogForAccount(
		account: SubscriptionAccount,
		accessToken: string,
		force = false,
	): Promise<readonly DevecoModelEntry[]> {
		const cached = catalogCache.get(account.id);
		if (!force && cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
			return cached.entries;
		}
		try {
			const entries = await fetchDevecoModelConfig(accessToken, fetchImpl);
			catalogCache.set(account.id, { entries: entries, fetchedAt: Date.now() });
			return entries;
		} catch (error) {
			if (cached) {
				return cached.entries;
			}
			throw error;
		}
	}

	/**
	 * 在当前账号目录里找模型；目录不可用时只允许内置回退项。
	 * @param account - 选中账号
	 * @param accessToken - 当前 access token
	 * @param model - 上游模型 ID
	 * @throws {ApiError} 目录确认没有该模型、或目录不可用且没有可信回退时抛出
	 */
	async function resolveUpstreamModel(
		account: SubscriptionAccount,
		accessToken: string,
		model: string,
	): Promise<DevecoModelEntry | undefined> {
		try {
			const entries = await catalogForAccount(account, accessToken);
			const match = findEntry(entries, model);
			if (match) {
				return match;
			}
			throw ApiError.badRequest(`${DEVECO_DISPLAY_NAME} 账号目录里没有模型：${model}`);
		} catch (error) {
			if (error instanceof ApiError && (error.statusCode === 400 || error.statusCode === 404)) {
				throw error;
			}
			// 目录接口抖动时只允许内置回退模型：未知模型继续放行会触发上游静默回落。
			const fallback = DEVECO_FALLBACK_MODELS.find((item) => item.id.toLowerCase() === model.toLowerCase());
			if (fallback) {
				return fallbackEntry(fallback);
			}
			const known = findEntry(catalogCache.get(account.id)?.entries ?? [], model);
			if (known) {
				return known;
			}
			throw ApiError.unavailable(`暂时无法读取 ${DEVECO_DISPLAY_NAME} 的模型目录，请稍后重试`);
		}
	}

	/**
	 * 该操作/模型是否由本适配器承接。
	 * @param operation - 端点操作
	 * @param model - 请求模型
	 */
	function supports(operation: SubscriptionOperation, model: string): boolean {
		if (!SUPPORTED_OPERATIONS.has(operation)) {
			return false;
		}
		const bare = bareModelId(model);
		if (bare.length === 0) {
			return false;
		}
		// 目录是账号级的，不能在 Provider 级别拿一个账号的目录拒绝另一个账号的模型。
		// 这里只做形状判断，具体可用性由 build 用当前账号的目录校验。
		return true;
	}

	/**
	 * DevEco 只有 Chat Completions 一条上游线。
	 * @param context - 请求上下文
	 * @throws {ApiError} 操作不在支持列表时抛出
	 */
	function route(context: SubscriptionRequestContext): SubscriptionDialect {
		if (!SUPPORTED_OPERATIONS.has(context.operation)) {
			throw ApiError.badRequest(`${DEVECO_DISPLAY_NAME} 不支持此操作：${context.operation}`);
		}
		return providerDialect(DEVECO_SOURCE, "chat", {
			validateResponse: validateUpstreamResponse,
			unwrapEvent: unwrapEvent,
		});
	}

	/**
	 * 去掉 `deveco/` 前缀；上游模型 ID 区分大小写。
	 * @param model - 公开模型
	 */
	function resolveModel(model: string): string {
		return bareModelId(model);
	}

	/**
	 * 构造上游请求。
	 * @param context - 已翻译的上游请求上下文
	 */
	async function build(context: SubscriptionUpstreamContext): Promise<SubscriptionUpstreamPlan> {
		const requested = bareModelId(context.model);
		const entry = await resolveUpstreamModel(context.account, context.credential, requested);
		if (!entry) {
			throw ApiError.badRequest(`${DEVECO_DISPLAY_NAME} 不支持模型：${context.model}`);
		}
		// 目录里的 ID 是权威大小写；客户端可能传来全小写，不能把这个变体发给上游。
		const model = entry.id;
		const body = asBodyRecord(context.upstreamBody);
		const ids = devecoChatContext(context);
		const upstreamBody = normalizeChatBody(body, model, entry, context.stream);
		const headers = {
			...(context.stream ? SSE_HEADERS : JSON_HEADERS),
			Authorization: `Bearer ${context.credential}`,
			lang: "en",
			"Chat-Id": ids.chatId,
			"Session-Id": ids.sessionId,
			"x-deveco-session": ids.sessionId,
			"x-deveco-task": ids.taskId,
			"x-deveco-client": `deveco-code@${DEVECO_CLIENT_VERSION}`,
			"User-Agent": `deveco/${DEVECO_CLIENT_VERSION}`,
			"X-DevEco-Improvement-Enabled": "false",
		};
		const plan = jsonPlan(
			joinUrl(DEVECO_STUDIO_BASE, context.stream ? DEVECO_CHAT_PATH : DEVECO_NO_STREAM_PATH),
			headers,
			upstreamBody,
			model,
			context.stream,
			"chat",
		);
		return {
			...plan,
			onResponseSettled: () => exitSessionQueue(context.credential, model, ids),
		};
	}

	/**
	 * 读取账号级目录；优先用第一个有凭据且可用的账号。
	 */
	async function catalog(): Promise<readonly SubscriptionCatalogModel[]> {
		let accounts: readonly SubscriptionAccount[];
		try {
			accounts = await dependencies.accounts.list(DEVECO_SOURCE);
		} catch {
			return DEVECO_FALLBACK_MODELS;
		}
		for (const account of accounts) {
			if (account.disabled) {
				continue;
			}
			try {
				const accessToken = await auth.ensureCredential(account);
				const entries = await catalogForAccount(account, accessToken);
				const models = devecoCatalogModels(entries);
				if (models.length > 0) {
					return models;
				}
			} catch {
				// 单个账号失败时继续尝试下一个。
			}
		}
		return DEVECO_FALLBACK_MODELS;
	}

	/**
	 * 查询一个账号的额度：优先积分，未开通积分时退回小时/周/月窗口。
	 * @param account - 选中账号
	 */
	async function quota(account: SubscriptionAccount): Promise<SubscriptionQuotaSnapshot> {
		const accessToken = await auth.ensureCredential(account);
		return await fetchDevecoQuotaSnapshot(accessToken, fetchImpl);
	}

	/**
	 * 启动时把目录拉一遍，避免第一个请求在 supports 阶段被误判。
	 */
	async function warmUp(): Promise<void> {
		await catalog();
	}

	return {
		source: DEVECO_SOURCE,
		displayName: DEVECO_DISPLAY_NAME,
		auth: auth,
		supports: supports,
		route: route,
		resolveModel: resolveModel,
		build: build,
		catalog: catalog,
		quota: quota,
		warmUp: warmUp,
	};

	/**
	 * 退出上游队列；响应已经交给调用方，失败只忽略。
	 * @param accessToken - 本次请求的 access token
	 * @param model - 上游模型
	 * @param ids - 会话/任务/聊天 ID
	 */
	async function exitSessionQueue(accessToken: string, model: string, ids: DevecoChatContext): Promise<void> {
		const url = `${joinUrl(DEVECO_STUDIO_BASE, DEVECO_EXIT_QUEUE_PATH)}?modelId=${encodeURIComponent(model)}`;
		try {
			await fetchImpl(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Session-Id": ids.sessionId,
					"x-deveco-session": ids.sessionId,
					"x-deveco-task": ids.taskId,
					"Chat-Id": ids.chatId,
					Authorization: `Bearer ${accessToken}`,
				},
				signal: AbortSignal.timeout(EXIT_QUEUE_TIMEOUT_MS),
			});
		} catch {
			// 队列清理是尽力而为：失败不应覆盖已经成功的模型响应。
		}
	}
}

/**
 * 解析错误体里的错误码。
 * @param body - 上游 JSON
 */
function errorCodeOf(body: Record<string, unknown> | undefined): number | undefined {
	if (!body) {
		return undefined;
	}
	for (const key of ["errorCode", "code"]) {
		const value = body[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			return value;
		}
		if (typeof value === "string" && value.trim().length > 0) {
			const parsed = Number(value);
			if (Number.isFinite(parsed)) {
				return parsed;
			}
		}
	}
	return undefined;
}

/**
 * 判断 JSON 响应体是不是上游错误。
 * @param body - 上游 JSON
 */
function isErrorBody(body: Record<string, unknown> | undefined): boolean {
	if (!body) {
		return false;
	}
	const explicit = body["errorCode"];
	if (explicit !== undefined && explicit !== null && errorCodeOf(body) !== 200 && errorCodeOf(body) !== 0) {
		return true;
	}
	const code = errorCodeOf(body);
	return code !== undefined && code !== 200 && code !== 0;
}

/**
 * 把 HTTP 200 的 JSON 错误改写成真实状态码。
 *
 * 这里只处理 JSON：真正的 SSE 成功响应是 `text/event-stream`，不会误伤。
 * @param response - 上游响应
 * @param body - 已解析的 JSON 响应体
 */
async function validateUpstreamResponse(response: Response, body: Record<string, unknown> | undefined): Promise<Response | undefined> {
	if (response.status !== 200) {
		return undefined;
	}
	const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
	let parsed = body;
	let text: string | undefined;
	if (parsed === undefined && contentType.includes("json") && response.body && !response.bodyUsed) {
		try {
			text = await response.clone().text();
			const candidate = JSON.parse(text) as unknown;
			parsed =
				candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
					? (candidate as Record<string, unknown>)
					: undefined;
		} catch {
			return undefined;
		}
	}
	if (!isErrorBody(parsed)) {
		return undefined;
	}
	const code = errorCodeOf(parsed);
	const status = code === 4016 || code === 401 || code === 5002 ? 401 : code === 429 ? 429 : code === 403 ? 403 : 400;
	const payload = text ?? JSON.stringify(parsed);
	const headers = new Headers(response.headers);
	headers.set("content-type", "application/json");
	headers.delete("content-length");
	headers.delete("content-encoding");
	return new Response(payload, {
		status: status,
		headers: headers,
	});
}

/**
 * SSE 帧里的错误也要让调用方看见，而不是被翻译器当成空增量丢掉。
 * @param _context - 请求上下文
 * @param event - 上游事件
 * @throws {ApiError} 事件携带错误码时抛出
 */
function unwrapEvent(_context: SubscriptionRequestContext, event: Record<string, unknown>): Record<string, unknown> {
	if (isErrorBody(event)) {
		const message = asString(event["errorMsg"] ?? event["message"] ?? event["error"]) ?? "DevEco Code 流式响应失败";
		throw ApiError.badRequest(message);
	}
	return event;
}

/**
 * 构造每次请求的会话/任务/聊天 ID。
 * @param context - 上游上下文
 */
function devecoChatContext(context: SubscriptionUpstreamContext): DevecoChatContext {
	const rawSession = sanitizeHeaderValue(sessionKeyValue(context.sessionKey), 512);
	const sessionId = rawSession.length > 0 ? sessionIdFrom(rawSession) : freshId("ses");
	const chatId = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
	const taskId = taskIdFrom(sessionId, context.body);
	return { sessionId: sessionId, taskId: taskId, chatId: chatId };
}

/**
 * 把任意会话键映射成 DevEco 能接受的 30 字符 ID。
 * @param caller - 调用方会话键
 */
function sessionIdFrom(caller: string): string {
	const trimmed = caller.trim();
	return DEVECO_ID_SHAPE.test(trimmed) && trimmed.startsWith("ses_") ? trimmed : idFrom("ses", trimmed);
}

/**
 * 同一用户回合内的任务 ID。
 *
 * DevEco Code 的 tool call 步骤共享一个 `x-deveco-task`，下一个用户消息才换。
 * 这里用「会话 + 最后一条用户消息内容」派生：消息内容不变，工具步骤再多也稳定。
 * @param sessionId - 会话 ID
 * @param body - 客户端请求体
 */
function taskIdFrom(sessionId: string, body: Record<string, unknown>): string {
	const content = lastUserContent(body);
	if (content === undefined) {
		return freshId("msg");
	}
	return idFrom("msg", `${sessionId}\u0000${countUserMessages(body)}\u0000${content}`);
}

/**
 * 统计用户消息数量。
 *
 * 同一段文本可能在新的回合再次出现（例如连续说「继续」），只用内容会让两个回合共用
 * 任务 ID；带上消息数后，工具步骤不变、新用户回合一定变化。
 * @param body - 客户端请求体
 */
function countUserMessages(body: Record<string, unknown>): number {
	let count = 0;
	for (const key of ["messages", "input"]) {
		const items = body[key];
		if (!Array.isArray(items)) {
			continue;
		}
		for (const item of items) {
			if (item !== null && typeof item === "object" && !Array.isArray(item)) {
				if ((item as Record<string, unknown>)["role"] === "user") {
					count += 1;
				}
			}
		}
	}
	return count;
}

/**
 * 取最后一条用户消息的文本；兼容 Chat 与 Responses 两种请求体。
 * @param body - 客户端请求体
 */
function lastUserContent(body: Record<string, unknown>): string | undefined {
	const messages = body["messages"];
	if (Array.isArray(messages)) {
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message !== null && typeof message === "object" && !Array.isArray(message)) {
				const record = message as Record<string, unknown>;
				if (record["role"] === "user") {
					return contentText(record["content"]);
				}
			}
		}
	}
	const input = body["input"];
	if (typeof input === "string") {
		return input;
	}
	if (Array.isArray(input)) {
		for (let index = input.length - 1; index >= 0; index -= 1) {
			const item = input[index];
			if (item !== null && typeof item === "object" && !Array.isArray(item)) {
				const record = item as Record<string, unknown>;
				if (record["role"] === "user") {
					return contentText(record["content"]);
				}
			}
		}
	}
	return undefined;
}

/**
 * 把消息内容压成稳定的文本。
 * @param content - 字符串或内容块数组
 */
function contentText(content: unknown): string | undefined {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return undefined;
	}
	const texts: string[] = [];
	for (const part of content) {
		if (part !== null && typeof part === "object" && !Array.isArray(part)) {
			const record = part as Record<string, unknown>;
			if (typeof record["text"] === "string") {
				texts.push(record["text"]);
			}
		}
	}
	return texts.length > 0 ? texts.join("\n") : undefined;
}

/**
 * 修正 Chat 请求体：模型、流式开关、思考开关与输出上限。
 * @param body - 翻译后的请求体
 * @param model - 上游模型
 * @param entry - 账号目录条目
 * @param stream - 是否流式
 */
function normalizeChatBody(
	body: Record<string, unknown>,
	model: string,
	entry: DevecoModelEntry,
	stream: boolean,
): Record<string, unknown> {
	const next: Record<string, unknown> = { ...body, model: model, stream: stream };
	delete next["stream_options"];
	if (next["max_tokens"] === undefined && next["max_completion_tokens"] === undefined) {
		next["max_tokens"] = Math.min(entry.maxOutputTokens, 8_192);
	}
	if (entry.reasoning) {
		// 目录把 thinking_mode 标成 on 的模型只接受开启思考；调用方传 disabled 也收敛到 enabled。
		next["thinking"] = { type: "enabled" };
		const effort = normalizeEffort(next["reasoning_effort"], entry);
		if (effort !== undefined) {
			next["reasoning_effort"] = effort;
		} else {
			delete next["reasoning_effort"];
		}
	} else {
		delete next["thinking"];
		delete next["reasoning_effort"];
	}
	return next;
}

/**
 * 把调用方的思考档位收敛到账号目录声明的值。
 * @param value - 客户端档位
 * @param entry - 目录条目
 */
function normalizeEffort(value: unknown, entry: DevecoModelEntry): string | undefined {
	const candidate = typeof value === "string" ? value.trim() : "";
	if (candidate.length > 0 && entry.reasoningLevels.includes(candidate)) {
		return candidate;
	}
	if (entry.defaultReasoningEffort && entry.reasoningLevels.includes(entry.defaultReasoningEffort)) {
		return entry.defaultReasoningEffort;
	}
	return undefined;
}

/**
 * 在目录里按精确 ID 找模型；大小写不一致时再做一次忽略大小写的兜底。
 * @param entries - 目录
 * @param model - 模型 ID
 */
function findEntry(entries: readonly DevecoModelEntry[], model: string): DevecoModelEntry | undefined {
	const exact = entries.find((entry) => entry.id === model);
	if (exact) {
		return exact;
	}
	const lower = model.toLowerCase();
	return entries.find((entry) => entry.id.toLowerCase() === lower);
}

/**
 * 把内置目录项补成请求侧需要的形状。
 * @param model - 内置目录项
 */
function fallbackEntry(model: SubscriptionCatalogModel): DevecoModelEntry {
	const metadata = model.metadata ?? {};
	return {
		id: model.id,
		group: typeof metadata["group"] === "string" ? metadata["group"] : "",
		reasoning: metadata["supportsReasoning"] === true,
		tools: metadata["supportsTools"] !== false,
		contextWindow: 32_768,
		maxOutputTokens: 8_192,
		reasoningLevels: [],
		inputModalities: ["text"],
		raw: {},
	};
}

/**
 * 去掉 provider 前缀。
 * @param model - 公开模型
 */
function bareModelId(model: string): string {
	const trimmed = model.trim();
	return trimmed.toLowerCase().startsWith(`${DEVECO_SOURCE}/`) ? trimmed.slice(DEVECO_SOURCE.length + 1) : trimmed;
}

/**
 * 由种子派生 30 字符 ID。
 * @param prefix - `ses` 或 `msg`
 * @param seed - 种子
 */
function idFrom(prefix: "ses" | "msg", seed: string): string {
	const digest = createHash("sha256").update(seed).digest();
	return `${prefix}_${digest.subarray(0, 6).toString("hex")}${base62(digest.subarray(6, 20))}`;
}

/**
 * 新 ID；上游只要求形状与长度，随机值足够。
 * @param prefix - `ses` 或 `msg`
 */
function freshId(prefix: "ses" | "msg"): string {
	return `${prefix}_${randomBytes(6).toString("hex")}${base62(randomBytes(14))}`;
}

/**
 * 把字节映射成 base62。
 * @param bytes - 随机字节
 */
function base62(bytes: Uint8Array): string {
	let result = "";
	for (const byte of bytes) {
		result += BASE62[byte % BASE62.length];
	}
	return result;
}

/** 积分查询结果。 */
type CreditResult = { readonly kind: "credits"; readonly snapshot: SubscriptionQuotaSnapshot } | { readonly kind: "unavailable" };

/**
 * 读取 DevEco 账号的额度快照：优先积分，未开通时退回小时/周/月窗口。
 *
 * 管理面的单账号额度接口走旧 `quotaForAccount` 归一化路径，不能直接拿到适配器的
 * 快照，因此这里同时作为两条额度路径共用的上游读取入口。
 * @param accessToken - access token
 * @param fetchImpl - fetch
 */
export async function fetchDevecoQuotaSnapshot(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<SubscriptionQuotaSnapshot> {
	const fetchedAt = new Date().toISOString();
	const credit = await fetchCredit(accessToken, fetchImpl);
	if (credit.kind === "credits") {
		return { ...credit.snapshot, fetchedAt: fetchedAt };
	}
	const windows = await fetchUsageWindows(accessToken, fetchImpl);
	return { plan: "DevEco Code", windows: windows, fetchedAt: fetchedAt };
}

/**
 * 查询积分；未开通积分时返回 unavailable，让调用方退回小时/周/月窗口。
 * @param accessToken - access token
 * @param fetchImpl - fetch
 */
async function fetchCredit(accessToken: string, fetchImpl: typeof fetch): Promise<CreditResult> {
	const response = await postJsonWithTimeout(
		`${DEVECO_STUDIO_BASE}${DEVECO_CREDIT_PATH}`,
		accessToken,
		fetchImpl,
		{ "Content-Type": "application/json;charset=UTF-8" },
		undefined,
	);
	const body = await jsonObject(response);
	const code = errorCodeOf(body);
	if (code === 401 || code === 4016 || code === 5002) {
		throw ApiError.unavailable("DevEco Code 拒绝了这个登录，请重新登录");
	}
	const disabled = response.status === 200 && code === 409;
	const notBuilt = response.status === 404 || response.status === 501 || (response.status === 401 && code === 124002);
	if (notBuilt || disabled) {
		return { kind: "unavailable" };
	}
	if (response.status !== 200 || code !== 200) {
		const message = asString(body?.["message"] ?? body?.["errorMsg"]);
		throw ApiError.unavailable(`DevEco Code 积分查询失败${message ? `：${message}` : `（HTTP ${response.status}）`}`);
	}
	const data = body?.["data"];
	const record = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
	if (!record) {
		throw ApiError.unavailable("DevEco Code 积分响应缺少 data");
	}
	const balance = numberField(record["availableCredit"]);
	const used = numberField(record["totalUsedCredit"]);
	const total = numberField(record["totalGrantedCredit"]);
	const windows: SubscriptionQuotaWindow[] = [];
	if (balance !== undefined) {
		windows.push({
			name: "Credits",
			...(total !== undefined && total > 0 ? { remainingFraction: Math.max(0, Math.min(1, balance / total)) } : {}),
			raw: { availableCredit: balance, totalUsedCredit: used, totalGrantedCredit: total },
		});
	}
	return {
		kind: "credits",
		snapshot: {
			plan: "DevEco Code",
			...(balance === undefined
				? {}
				: {
						balances: {
							availableCredit: Math.max(0, balance),
							...(used === undefined ? {} : { totalUsedCredit: used }),
							...(total === undefined ? {} : { totalGrantedCredit: total }),
						},
					}),
			...(windows.length === 0 ? {} : { windows: windows }),
			fetchedAt: new Date().toISOString(),
		},
	};
}

/**
 * 查询小时/周/月窗口。
 * @param accessToken - access token
 * @param fetchImpl - fetch
 */
async function fetchUsageWindows(accessToken: string, fetchImpl: typeof fetch): Promise<readonly SubscriptionQuotaWindow[]> {
	const chatId = randomBytes(16).toString("hex");
	const response = await postJsonWithTimeout(
		`${DEVECO_STUDIO_BASE}${DEVECO_USAGE_QUOTA_PATH}`,
		accessToken,
		fetchImpl,
		{ "Content-Type": "application/json", "Chat-Id": chatId },
		undefined,
	);
	if (!response.ok) {
		throw ApiError.unavailable(`DevEco Code 额度查询失败（HTTP ${response.status}）`);
	}
	const body = await jsonObject(response);
	const code = errorCodeOf(body);
	if (code === 401 || code === 4016 || code === 5002) {
		throw ApiError.unavailable("DevEco Code 拒绝了这个登录，请重新登录");
	}
	const data = body?.["data"];
	const record = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
	if (!record) {
		throw ApiError.unavailable("DevEco Code 额度响应缺少 data");
	}
	const windows: SubscriptionQuotaWindow[] = [];
	for (const [key, name] of [
		["userHourly", "Hourly"],
		["userWeekly", "Weekly"],
		["userMonthly", "Monthly"],
	] as const) {
		const window = record[key];
		if (window === null || typeof window !== "object" || Array.isArray(window)) {
			continue;
		}
		const entry = window as Record<string, unknown>;
		if (entry["enabled"] !== true) {
			continue;
		}
		const usage = entry["usage"];
		const first =
			usage !== null && typeof usage === "object" && !Array.isArray(usage)
				? Object.values(usage as Record<string, unknown>)[0]
				: undefined;
		const usageRecord =
			first !== null && typeof first === "object" && !Array.isArray(first) ? (first as Record<string, unknown>) : undefined;
		const used = numberField(usageRecord?.["used"]);
		const total = numberField(usageRecord?.["total"]);
		if (used === undefined || total === undefined || total <= 0) {
			continue;
		}
		const reset = parseResetTime(entry["nextResetTime"]);
		windows.push({
			name: name,
			remainingFraction: Math.max(0, Math.min(1, 1 - used / total)),
			...(reset ? { resetTime: reset } : {}),
			raw: { used: used, total: total, nextResetTime: entry["nextResetTime"] },
		});
	}
	if (windows.length === 0) {
		throw ApiError.unavailable("DevEco Code 没有返回可用额度窗口");
	}
	return windows;
}

/**
 * 发一个带 Bearer 的 POST；超时后中止。
 * @param url - 地址
 * @param accessToken - access token
 * @param fetchImpl - fetch
 * @param headers - 额外请求头
 * @param body - 请求体
 */
async function postJsonWithTimeout(
	url: string,
	accessToken: string,
	fetchImpl: typeof fetch,
	headers: Record<string, string>,
	body: string | undefined,
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), QUOTA_TIMEOUT_MS);
	try {
		return await fetchImpl(url, {
			method: "POST",
			headers: { ...headers, Authorization: `Bearer ${accessToken}`, lang: "cn", Accept: "application/json" },
			...(body === undefined ? {} : { body: body }),
			signal: controller.signal,
		});
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw ApiError.unavailable(`DevEco Code 额度请求失败：${reason}`);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 读取 JSON 对象；解析失败返回 undefined。
 * @param response - 响应
 */
async function jsonObject(response: Response): Promise<Record<string, unknown> | undefined> {
	try {
		const parsed = (await response.json()) as unknown;
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 数字字段，兼容数字字符串。
 * @param value - 原值
 */
function numberField(value: unknown): number | undefined {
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
 * 把上游重置时间转成 ISO；无效时缺省。
 * @param value - 原值
 */
function parseResetTime(value: unknown): string | undefined {
	if (typeof value !== "string" || value.trim().length === 0) {
		return undefined;
	}
	const trimmed = value.trim();
	// 上游的 nextResetTime 是带空格、无时区的 UTC 时间；官方 CLI 在格式化前也会补上 T 和 Z。
	// 显式补 Z，避免网关部署在非 UTC 时区时把重置时间整体偏移。
	const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed) ? `${trimmed.replace(" ", "T")}Z` : trimmed;
	const parsed = Date.parse(normalized);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}
