/**
 * 原生订阅额度查询。
 *
 * 这一层直接用账号凭据打上游额度接口，替代原先「网关 → CPA 管理接口 → 插件」的链路：
 * - 五家 OAuth 来源的请求 URL / 请求头沿用 {@link buildCliProxyQuotaRequests}；
 * - CommandCode / OpenCode Go 的账户接口按插件实现补齐（同一 authority，Bearer key）；
 * - 归一化复用现有 `normalizeCliProxy*` 函数，按 provider 分派。
 *
 * 凭据只出现在请求头里：`$TOKEN$` 在发请求前替换，错误信息、URL、返回值都不带 key。
 * 请求逐个串行执行，`fallback_group` 内的后续请求在组内首次成功后跳过（Antigravity
 * 三个区域域名即按此兜底）。
 *
 * 为了不与 `src/cliproxy` 产生两份会漂移的协议定义，这里直接复用它的请求构造与
 * 归一化实现；等迁移把那段实现搬进本目录时，替换这些导入即可，本文件的执行与分派逻辑
 * 不需要改。
 */

import {
	buildCliProxyQuotaRequests,
	normalizeCliProxyCommandCodeQuota,
	normalizeCliProxyPluginQuota,
	normalizeCliProxyQuota,
	type CliProxyQuotaRequest,
} from "../../../cliproxy/CliProxyQuota";
import type { CliProxyAccountQuota } from "../../../cliproxy/CliProxyTypes";
import { ApiError } from "../../../core/api/ApiError";
import type { SubscriptionBillingState } from "../../../types/subscriptionSource";
import { COMMANDCODE_API_BASE, OPENCODE_API_BASE, OPENKODO_API_ORIGIN } from "../catalog/dynamicCatalog";
import { fetchDevecoQuotaSnapshot } from "../providers/deveco";
import type { SubscriptionAccount, SubscriptionQuotaSnapshot, SubscriptionSource } from "../types";

/** 单次额度接口超时（毫秒）：管理面查询要快速失败，不继承上游请求预算。 */
export const QUOTA_REQUEST_TIMEOUT_MS = 30_000;

/**
 * 额度失败信息里回显的上游错误正文长度上限。
 *
 * 额度是给人看的辅助信息，正文够判断原因即可；不截断会把整页 HTML 或一屏 JSON
 * 塞进账号卡片与系统日志。
 */
const QUOTA_ERROR_DETAIL_LIMIT = 200;

/**
 * 额度接口返回非 2xx。
 *
 * 除了给人看的消息，还保留上游状态码：上层据此判断这次失败是不是「上游不认当前
 * 凭据」（401/403），从而刷新一次凭据后重试。对外仍然是 503，因为额度查询失败
 * 不是调用方的鉴权问题，而是这块辅助能力暂时不可用。
 */
export class QuotaHttpError extends ApiError {
	/**
	 * @param upstreamStatus - 上游 HTTP 状态码
	 * @param message - 面向用户的错误描述
	 */
	constructor(
		readonly upstreamStatus: number,
		message: string,
	) {
		super(503, message);
	}
}

/**
 * 判断额度失败是否属于「上游不认当前凭据」。
 *
 * 401 是明确的凭证失效；403 也一并算进来，因为部分上游用 403 表达 token 被撤销或
 * 账号被停用。两者都值得刷新一次凭据再试：刷新不解决问题时第二次失败会带着新的
 * 上游原文回来，不会掩盖原始错误。
 * @param error - 捕获值
 */
export function isQuotaCredentialRejection(error: unknown): boolean {
	return error instanceof QuotaHttpError && (error.upstreamStatus === 401 || error.upstreamStatus === 403);
}

/** CommandCode 账户接口路径；与 `provider/v1` 同 authority，但在 OpenAI 兼容面之外。 */
const COMMANDCODE_ACCOUNT_PATHS = {
	credits: "/alpha/billing/credits",
	subscription: "/alpha/billing/subscriptions",
	whoami: "/alpha/whoami?limits=1",
} as const;

/** OpenCode Go 额度路径（相对 `…/zen/go/v1`）。 */
const OPENCODE_USAGE_PATH = "/usage";

/** OpenCode Console 的 Go 订阅状态路径；与 Console Go 页面读取的是同一接口。 */
const OPENCODE_GO_STATUS_PATH = "/console/api/go/status";

/** OpenCode Go 的额度窗口名，顺序即展示顺序。 */
const OPENCODE_USAGE_WINDOWS: readonly string[] = ["rolling", "weekly", "monthly"];

/** OpenKodo 的订阅额度路径（官方只读插件接口）。 */
const OPENKODO_USAGE_PATH = "/api/plugin/usage";

/**
 * CommandCode 套餐表：planId → [展示名, 月度计划额度]。仅作展示分母。
 *
 * 上游 `/alpha/billing/subscriptions` 只回 `planId`，不回金额，`/alpha/billing/credits`
 * 也只给 5 小时与每周的上限和剩余值，所以月度额度没有可自动获取的来源，这张表是唯一
 * 的分母兜底。展示用的额度池取 `max(计划额度, 剩余 credits) + 已购`，所以上游改了套餐
 * 额度、这张表还没跟上时，卡片只会把分母说小，不会把可用余额说多。
 */
const COMMANDCODE_PLANS: Readonly<Record<string, readonly [string, number]>> = {
	"individual-goat": ["GOAT", 70],
	"individual-pro": ["Pro", 30],
	"individual-pro-v1": ["Pro", 80],
	"individual-provider": ["Provider", 15],
	"individual-max": ["Max", 150],
	"individual-ultra": ["Ultra", 300],
	"teams-pro": ["Teams Pro", 40],
};

/** 已收集的额度响应。 */
interface QuotaPayload {
	/** 请求 id；归一化按 id 取用。 */
	readonly id: string;
	/** 已解析的响应体。 */
	readonly body: unknown;
}

/** 额度请求；`optional` 的失败不阻断整体结果。 */
interface QuotaCall extends CliProxyQuotaRequest {
	/** 失败时是否允许继续（best-effort 请求）。 */
	readonly optional?: boolean;
}

/** 一个 CommandCode 套餐的身份与额度。 */
interface CommandCodePlan {
	/** 展示名；未知套餐时缺省。 */
	readonly name?: string;
	/** 月度计划额度；未知套餐为 0。 */
	readonly allowance: number;
}

/** CommandCode 账户快照：额度结构 + 账号标识。 */
interface CommandCodeSnapshot {
	/** 归一化前的 `usage` 结构。 */
	readonly usage: Record<string, unknown>;
	/** 展示标签（`<org> (<email>)`）。 */
	readonly label?: string;
	/** 邮箱。 */
	readonly email?: string;
	/** 账单接口明确给出的订阅状态；接口缺失、失败或不可判定时缺省。 */
	readonly subscriptionState?: SubscriptionBillingState;
}

/**
 * 查询一个订阅账号的额度。
 * @param source - 账号来源
 * @param account - 账号
 * @param credential - 已就绪的凭据（OAuth access token 或 API key）
 * @param fetchImpl - 注入的 fetch；测试使用
 * @returns 归一化后的额度
 * @throws ApiError 上游拒绝、响应无效或该来源不支持额度查询时抛出
 */
export function quotaForAccount(
	source: SubscriptionSource,
	account: SubscriptionAccount,
	credential: string,
	fetchImpl: typeof fetch = fetch,
): Promise<CliProxyAccountQuota> {
	return executeQuotaRequests(source, account.raw, credential, fetchImpl);
}

/**
 * 把管理面同形的额度结果转成调度用的桥接层快照。
 *
 * 周期刷新与手动查询共用同一份额度结果，但调度注册表（额度闸门与消耗优先级）消费的是
 * 桥接层窗口形状：剩余比例与重置时间。各 Provider 在 quota() 里自带映射；这里只推导
 * 调度需要的部分，剩余比例与重置时间逐窗口与各 Provider 的映射一致，名称取 label、
 * 缺省回退 id。余额等调度不读的字段不再构造。
 * @param quota - 管理面同形的额度结果
 */
export function bridgeSnapshotOf(quota: CliProxyAccountQuota): SubscriptionQuotaSnapshot {
	return {
		...(quota.plan !== null && quota.plan.length > 0 ? { plan: quota.plan } : {}),
		...(quota.subscription_expires_at ? { expiresAt: quota.subscription_expires_at } : {}),
		...(quota.subscription_state ? { subscriptionState: quota.subscription_state } : {}),
		windows: quota.windows.map((window) => ({
			name: window.label.length > 0 ? window.label : window.id,
			...(typeof window.remaining_percent === "number" && Number.isFinite(window.remaining_percent)
				? { remainingFraction: Math.min(1, Math.max(0, window.remaining_percent / 100)) }
				: {}),
			...(window.resets_at ? { resetTime: window.resets_at } : {}),
		})),
		...(quota.email ? { email: quota.email } : {}),
		fetchedAt: quota.fetched_at,
	};
}

/**
 * 执行某来源的额度查询。
 *
 * 请求按构造顺序串行发出；必选请求失败立即抛出，`optional` 请求与 `fallback_group`
 * 请求失败只丢弃该次响应。所有响应收齐后按 provider 分派归一化。
 * @param provider - 来源/provider 名（大小写与空白不敏感）
 * @param authFile - 账号 auth JSON；提供账户元数据（如 Codex account id、Antigravity project）
 * @param credential - 已就绪的凭据；用于替换请求头里的 `$TOKEN$`
 * @param fetchImpl - 注入的 fetch；测试使用
 * @returns 归一化后的额度
 * @throws ApiError 凭据缺失、必选请求失败、响应无效或该来源不支持额度查询时抛出
 */
export async function executeQuotaRequests(
	provider: string,
	authFile: Record<string, unknown>,
	credential: string,
	fetchImpl: typeof fetch = fetch,
): Promise<CliProxyAccountQuota> {
	const name = provider.trim().toLowerCase();
	const token = credential.trim();
	if (token.length === 0) {
		throw ApiError.unavailable(`${name || "订阅"} 账号缺少可用凭据`);
	}
	if (name === "deveco") {
		return await devecoQuotaForAccount(token, fetchImpl);
	}
	const payloads: QuotaPayload[] = [];
	const satisfied = new Set<string>();
	const failures = new Map<string, unknown>();
	for (const call of buildQuotaCalls(name, authFile)) {
		const group = call.fallback_group;
		if (group !== undefined && satisfied.has(group)) {
			continue;
		}
		try {
			const body = await callQuotaEndpoint(name, call, token, fetchImpl);
			payloads.push({ id: call.id, body: body });
			if (group !== undefined) {
				satisfied.add(group);
			}
		} catch (error) {
			failures.set(call.id, error);
			if (call.optional !== true && group === undefined) {
				throw error;
			}
		}
	}
	return normalizeQuotaPayloads(name, payloads, authFile, failures);
}

/**
 * 把 DevEco 的订阅额度快照映射成管理面旧额度接口的结构。
 *
 * DevEco 适配器的后台额度刷新直接读快照，而账号卡片仍走 `/subscriptions/accounts/:id/quota`
 * 的 `CliProxyAccountQuota` 结构。两边共用上游读取函数，避免积分接口与窗口回退逻辑漂移。
 * @param accessToken - access token
 * @param fetchImpl - fetch
 */
async function devecoQuotaForAccount(accessToken: string, fetchImpl: typeof fetch): Promise<CliProxyAccountQuota> {
	const snapshot = await fetchDevecoQuotaSnapshot(accessToken, fetchImpl);
	const windows = (snapshot.windows ?? []).map((window) => {
		const remaining = window.remainingFraction;
		return {
			id: window.name.toLowerCase(),
			label: window.name,
			used_percent: remaining === undefined ? null : Math.round((1 - remaining) * 10_000) / 100,
			remaining_percent: remaining === undefined ? null : Math.round(remaining * 10_000) / 100,
			resets_at: window.resetTime ?? null,
		};
	});
	const balances: { label: string; used: number; limit: number; unit: string }[] = [];
	const available = snapshot.balances?.["availableCredit"];
	const total = snapshot.balances?.["totalGrantedCredit"];
	const used = snapshot.balances?.["totalUsedCredit"];
	if (available !== undefined) {
		if (total !== undefined) {
			balances.push({ label: "积分", used: used ?? Math.max(0, total - available), limit: total, unit: "积分" });
		} else {
			balances.push({ label: "可用积分", used: 0, limit: available, unit: "积分" });
		}
	}
	// 积分未开通时，上游的 usage 键会把同一份小时额度按模型重复列出；适配器用第一个桶
	// 作为窗口，这里只展示该窗口的绝对用量，不能再把 usage 的各个键相加。
	for (const window of snapshot.windows ?? []) {
		const windowUsed = numberValue(window.raw?.["used"]);
		const windowTotal = numberValue(window.raw?.["total"]);
		if (windowUsed === undefined || windowTotal === undefined || windowTotal <= 0) {
			continue;
		}
		balances.push({
			label: `${window.name} 免费额度`,
			used: windowUsed,
			limit: windowTotal,
			unit: "tokens",
		});
	}
	return {
		provider: "deveco",
		plan: snapshot.plan ?? null,
		subscription_expires_at: snapshot.expiresAt ?? null,
		windows: windows,
		balances: balances,
		...(snapshot.email ? { email: snapshot.email } : {}),
		fetched_at: snapshot.fetchedAt,
	};
}

/**
 * 构造某来源的额度请求。
 * @param provider - 已归一化的 provider 名
 * @param authFile - 账号 auth JSON
 * @returns 有序请求列表
 * @throws ApiError 该来源不支持额度查询时抛出
 */
function buildQuotaCalls(provider: string, authFile: Record<string, unknown>): QuotaCall[] {
	const bearer: Record<string, string> = { Authorization: "Bearer $TOKEN$", Accept: "application/json" };
	if (provider === "commandcode") {
		const base = commandCodeAccountBase();
		return [
			{ id: "credits", method: "GET", url: `${base}${COMMANDCODE_ACCOUNT_PATHS.credits}`, header: bearer },
			{
				id: "subscription",
				method: "GET",
				url: `${base}${COMMANDCODE_ACCOUNT_PATHS.subscription}`,
				header: bearer,
				optional: true,
			},
			{ id: "whoami", method: "GET", url: `${base}${COMMANDCODE_ACCOUNT_PATHS.whoami}`, header: bearer, optional: true },
		];
	}
	if (provider === "opencode-go") {
		// 两个请求都要允许失败后继续：订阅已结束时 /usage 会返回 403，只有拿到 Console
		// 的 status 才能确认「没有有效订阅」，而不是把 403 当成额度查询失败。
		return [
			{ id: "usage", method: "GET", url: `${openCodeBase()}${OPENCODE_USAGE_PATH}`, header: bearer, optional: true },
			{
				id: "go-status",
				method: "GET",
				url: `${new URL(OPENCODE_API_BASE).origin}${OPENCODE_GO_STATUS_PATH}`,
				header: bearer,
				optional: true,
			},
		];
	}
	if (provider === "openkodo") {
		return [{ id: "usage", method: "GET", url: `${OPENKODO_API_ORIGIN}${OPENKODO_USAGE_PATH}`, header: bearer }];
	}
	// 五家 OAuth 来源沿用 CLIProxy 的请求定义；profile 与 xAI 的两次计费查询都是 best-effort。
	return buildCliProxyQuotaRequests(provider, authFile).map((request) => ({
		...request,
		optional: request.id === "profile" || provider === "xai",
	}));
}

/**
 * 从 provider 基址推导 CommandCode 账户接口根。
 *
 * 账户面与 OpenAI 兼容面同 authority，去掉 `/provider/v1` 后即可复用同一主机，
 * 因此换成自建/预发基址时不需要第二个配置项。
 * @returns 账户接口根，例如 `https://api.commandcode.ai`
 */
function commandCodeAccountBase(): string {
	const parsed = new URL(COMMANDCODE_API_BASE);
	const path = parsed.pathname.replace(/\/+$/, "");
	const stripped = path.endsWith("/provider/v1")
		? path.slice(0, -"/provider/v1".length)
		: path.endsWith("/provider")
			? path.slice(0, -"/provider".length)
			: path;
	return `${parsed.origin}${stripped}`;
}

/**
 * OpenCode Go 上游基址（去掉尾部斜杠）。
 */
function openCodeBase(): string {
	return OPENCODE_API_BASE.replace(/\/+$/, "");
}

/**
 * 发起一次额度请求并解析 JSON。
 * @param provider - provider 名；用于错误信息
 * @param call - 请求定义
 * @param token - 凭据
 * @param fetchImpl - fetch 实现
 * @returns 已解析的响应体
 * @throws ApiError 网络失败、非 2xx、空响应或非法 JSON 时抛出
 */
async function callQuotaEndpoint(provider: string, call: QuotaCall, token: string, fetchImpl: typeof fetch): Promise<unknown> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), QUOTA_REQUEST_TIMEOUT_MS);
	try {
		const response = await fetchImpl(call.url, {
			method: call.method,
			headers: withCredential(call.header, token),
			...(call.data === undefined ? {} : { body: call.data }),
			signal: controller.signal,
		});
		if (!response.ok) {
			const detail = await describeQuotaFailureResponse(response, token);
			throw new QuotaHttpError(
				response.status,
				`${provider} 订阅额度查询失败: HTTP ${response.status}${detail === undefined ? "" : `: ${detail}`}`,
			);
		}
		const text = await response.text();
		if (text.trim().length === 0) {
			throw ApiError.unavailable(`${provider} 订阅额度响应为空`);
		}
		try {
			return JSON.parse(text) as unknown;
		} catch {
			throw ApiError.unavailable(`${provider} 订阅额度响应无效`);
		}
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable(`${provider} 订阅额度查询失败: ${describeFailure(error)}`);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 把请求头里的 `$TOKEN$` 换成实际凭据。
 * @param header - 请求头模板
 * @param token - 凭据
 * @returns 替换后的请求头
 */
function withCredential(header: Record<string, string>, token: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [name, value] of Object.entries(header)) {
		result[name] = value.includes("$TOKEN$") ? value.replaceAll("$TOKEN$", token) : value;
	}
	return result;
}

/**
 * 按 provider 分派归一化。
 * @param provider - provider 名
 * @param payloads - 已收集的响应
 * @param authFile - 账号 auth JSON
 * @param failures - 没有进入 payloads 的请求错误；归一化时需要据此保留原始失败原因
 * @returns 归一化后的额度
 * @throws ApiError 响应无法归一化或该来源不支持时抛出
 */
function normalizeQuotaPayloads(
	provider: string,
	payloads: QuotaPayload[],
	authFile: Record<string, unknown>,
	failures: ReadonlyMap<string, unknown> = new Map(),
): CliProxyAccountQuota {
	if (provider === "commandcode") {
		return normalizeCommandCodeQuota(payloads, authFile);
	}
	if (provider === "opencode-go") {
		return normalizeOpenCodeQuota(payloads, failures);
	}
	if (provider === "openkodo") {
		return normalizeOpenKodoQuota(payloads);
	}
	return normalizeCliProxyQuota(provider, payloads, authFile);
}

/**
 * CommandCode：账户接口响应 → 插件格式的账号卡片 → 现有归一化函数。
 *
 * 这里只负责补上插件侧派生过的字段（套餐名/额度、月度窗口、展示标签），
 * 百分比与余额口径仍由 `normalizeCliProxyCommandCodeQuota` 决定。
 * @param payloads - credits / subscription / whoami 响应
 * @param authFile - 账号 auth JSON
 * @returns 归一化后的额度
 * @throws ApiError credits 响应无效、卡片不可解析或上游报了账户错误时抛出
 */
function normalizeCommandCodeQuota(payloads: QuotaPayload[], authFile: Record<string, unknown>): CliProxyAccountQuota {
	const credits = recordOf(payloadById(payloads, "credits"));
	if (!credits) {
		throw ApiError.unavailable("CommandCode 额度响应无效");
	}
	const snapshot = commandCodeSnapshot(
		credits,
		recordOf(payloadById(payloads, "subscription")),
		recordOf(payloadById(payloads, "whoami")),
	);
	const authIndex = commandCodeAuthIndex(authFile);
	const card: Record<string, unknown> = { key_id: authIndex, usage: snapshot.usage };
	if (snapshot.label !== undefined) {
		card["label"] = snapshot.label;
	}
	if (snapshot.email !== undefined) {
		card["email"] = snapshot.email;
	}
	const normalized = normalizeCliProxyCommandCodeQuota(card, authIndex);
	if (!normalized) {
		throw ApiError.unavailable("CommandCode 未返回可展示的订阅额度");
	}
	// 已取消订阅的账号本来就没有套餐、窗口与余额：这是供应商确认的事实，不是没读到
	// 额度。继续按 503 处理会让卡片一直报错，也看不出账号状态已经变化。
	if (
		snapshot.subscriptionState !== "canceled" &&
		normalized.windows.length === 0 &&
		normalized.balances.length === 0 &&
		normalized.plan === null
	) {
		throw ApiError.unavailable("CommandCode 未返回可展示的订阅额度");
	}
	return {
		provider: "commandcode",
		...normalized,
		...(snapshot.subscriptionState === undefined ? {} : { subscription_state: snapshot.subscriptionState }),
		fetched_at: new Date().toISOString(),
	};
}

/**
 * 判定 CommandCode 账单接口给出的订阅状态。
 *
 * 只认 `success: true` 且带 `data` 字段的成功响应：
 * - `data: null`（取消后生产实测返回）或 `status` 为 `canceled` / `incomplete_expired`
 *   表示没有有效订阅；
 * - `cancelAtPeriodEnd: true` 表示当前周期仍有效、到期不续订（`canceling`）；
 * - 其余带 `planId` 的订阅按有效处理。
 * `success: false` 或订阅请求失败时返回 undefined，不把它们当成已取消。
 * @param subscription - `/alpha/billing/subscriptions` 响应；请求失败时缺省
 * @returns 可判定的订阅状态；无法判断时为 undefined
 */
function commandCodeSubscriptionState(subscription: Record<string, unknown> | null): SubscriptionBillingState | undefined {
	if (!subscription || subscription["success"] === false || !Object.hasOwn(subscription, "data")) {
		return undefined;
	}
	const data = recordOf(subscription["data"]);
	if (data === null) {
		return "canceled";
	}
	const status = textOf(data["status"])?.toLowerCase();
	if (status === "canceled" || status === "incomplete_expired") {
		return "canceled";
	}
	if (textOf(data["planId"]) === undefined) {
		return undefined;
	}
	if (data["cancelAtPeriodEnd"] === true) {
		return "canceling";
	}
	return "active";
}

/**
 * 组装 CommandCode 账户快照。
 * @param credits - `/alpha/billing/credits` 响应
 * @param subscription - `/alpha/billing/subscriptions` 响应；缺失时只丢套餐信息
 * @param whoami - `/alpha/whoami?limits=1` 响应；缺失时只丢展示身份
 * @returns 账号快照
 */
function commandCodeSnapshot(
	credits: Record<string, unknown>,
	subscription: Record<string, unknown> | null,
	whoami: Record<string, unknown> | null,
): CommandCodeSnapshot {
	const credit = recordOf(credits["credits"]);
	const windowLimits = recordOf(credits["windowLimits"]);
	const subscriptionState = commandCodeSubscriptionState(subscription);
	const subscriptionData = recordOf(subscription?.["data"]);
	const subscriptionActive = subscriptionState !== "canceled";
	const plan = subscriptionActive ? commandCodePlan(textOf(subscriptionData?.["planId"])) : { allowance: 0 };
	const creditsLeft = numberValue(credit?.["monthlyCredits"]) ?? 0;
	const purchased = numberValue(credit?.["purchasedCredits"]) ?? 0;
	const periodEnd = subscriptionActive ? isoTimestamp(textOf(subscriptionData?.["currentPeriodEnd"])) : undefined;
	const month = subscriptionActive ? commandCodeMonthWindow(plan.allowance, creditsLeft, purchased, periodEnd) : undefined;
	const usage: Record<string, unknown> = {
		credits_left: creditsLeft,
		purchased_credits: purchased,
		five_hour: commandCodeWindow(recordOf(windowLimits?.["fiveHour"])),
		weekly: commandCodeWindow(recordOf(windowLimits?.["weekly"])),
	};
	if (plan.name !== undefined) {
		usage["plan"] = plan.name;
	}
	if (plan.allowance > 0) {
		usage["plan_credits"] = plan.allowance;
	}
	if (month !== undefined) {
		usage["month"] = month;
	}
	const user = recordOf(whoami?.["user"]);
	const org = recordOf(whoami?.["org"]);
	const email = textOf(user?.["email"]);
	const orgLogin = textOf(org?.["login"]);
	const label = email !== undefined && orgLogin !== undefined ? `${orgLogin} (${email})` : email;
	return {
		usage: usage,
		...(label === undefined ? {} : { label: label }),
		...(email === undefined ? {} : { email: email }),
		...(subscriptionState === undefined ? {} : { subscriptionState: subscriptionState }),
	};
}

/**
 * 把一个账户窗口映射为归一化函数认得的形状。
 *
 * 只给 used/cap，让 `normalizeCliProxyCommandCodeQuota` 自己算百分比，避免两处取整口径；
 * cap 缺失（不限额或上游未给）时返回 undefined，宁可不画也不编一个没有分母的进度。
 * @param window - 账户窗口
 * @returns `{used, cap, resets_at?}`；窗口缺失或无 cap 时为 undefined
 */
function commandCodeWindow(window: Record<string, unknown> | null): Record<string, unknown> | undefined {
	if (!window) {
		return undefined;
	}
	const used = numberValue(window["used"]) ?? 0;
	const cap = numberValue(window["cap"]) ?? 0;
	if (cap <= 0) {
		return undefined;
	}
	const resetsAt = isoTimestampFromMillis(numberValue(window["resetAt"]));
	return { used: used, cap: cap, ...(resetsAt === undefined ? {} : { resets_at: resetsAt }) };
}

/**
 * 月度计划额度窗口。
 *
 * CommandCode 只报「剩余计划额度」，池子按供应商 CLI 的口径推导：
 * `pool = max(allowance, creditsLeft) + purchased`，consumed = pool − 剩余。
 * 未知套餐没有分母，直接不产出窗口。
 * @param allowance - 套餐月度额度
 * @param creditsLeft - 剩余计划额度
 * @param purchased - 额外购买额度
 * @param periodEnd - 订阅当前周期结束时间
 * @returns `{used, cap, resets_at?}`；无法推导时为 undefined
 */
function commandCodeMonthWindow(
	allowance: number,
	creditsLeft: number,
	purchased: number,
	periodEnd: string | undefined,
): Record<string, unknown> | undefined {
	if (allowance <= 0) {
		return undefined;
	}
	const remaining = creditsLeft + purchased;
	const pool = Math.max(allowance, creditsLeft) + purchased;
	if (pool <= 0) {
		return undefined;
	}
	return {
		used: Math.max(0, pool - remaining),
		cap: pool,
		...(periodEnd === undefined ? {} : { resets_at: periodEnd }),
	};
}

/**
 * 解析 CommandCode 套餐。
 * @param planId - 上游 planId
 * @returns 套餐展示名与月度额度；未知套餐只返回额度 0
 */
function commandCodePlan(planId: string | undefined): CommandCodePlan {
	if (planId === undefined) {
		return { allowance: 0 };
	}
	const id = planId.replaceAll("_", "-").toLowerCase();
	const exact = COMMANDCODE_PLANS[id];
	if (exact) {
		return { name: exact[0], allowance: exact[1] };
	}
	let best: readonly [string, number] | undefined;
	let bestLength = 0;
	for (const [key, value] of Object.entries(COMMANDCODE_PLANS)) {
		if (key.length > bestLength && id.startsWith(key)) {
			best = value;
			bestLength = key.length;
		}
	}
	return best ? { name: best[0], allowance: best[1] } : { allowance: 0 };
}

/**
 * 账户卡片里的 key_id：优先用 auth 索引，退回到账号 id。
 * @param authFile - 账号 auth JSON
 * @returns key_id；都没有时为空串
 */
function commandCodeAuthIndex(authFile: Record<string, unknown>): string {
	for (const key of ["auth_index", "authIndex", "key_id", "id"]) {
		const value = textOf(authFile[key]);
		if (value !== undefined) {
			return value;
		}
	}
	return "";
}

/**
 * 判定 OpenCode Console 响应里的 Go 订阅状态。
 *
 * Console 的 `/console/api/go/status` 是 Go 页面自己读的接口：订阅结束后 `product`
 * 仍是 go，但 `access` 为 null；取消续订时 `cancelAtPeriodEnd` 为 true，当前周期
 * 结束前仍有效。响应不完整或形状不认识时返回 undefined，不据此认定已取消。
 * @param payload - `/console/api/go/status` 响应体
 */
function openCodeSubscriptionState(payload: unknown): SubscriptionBillingState | undefined {
	const body = recordOf(payload);
	if (!body) {
		return undefined;
	}
	const product = textOf(body["product"])?.toLowerCase();
	if (product === undefined) {
		return undefined;
	}
	if (product !== "go" && product !== "go-plus" && product !== "go-teams") {
		return "canceled";
	}
	const access = recordOf(body["access"]);
	if (!access) {
		return "canceled";
	}
	if (body["cancelAtPeriodEnd"] === true || access["cancelAtPeriodEnd"] === true) {
		return "canceling";
	}
	return "active";
}

/**
 * OpenCode Go：`/usage` 响应 → 插件格式的 quota 结构 → 现有归一化函数。
 *
 * `/console/api/go/status` 的订阅状态决定「没有有效订阅」与「到期不续订」；没有这个
 * 状态时沿用原有的窗口校验。订阅结束后 `/usage` 会返回 403，这时状态请求的结论优先。
 * @param payloads - 已收集的响应
 * @param failures - 可选请求的失败，用于没有订阅状态时保留上游错误
 * @returns 归一化后的额度
 * @throws ApiError 响应缺少窗口或无法归一化时抛出
 */
function normalizeOpenCodeQuota(payloads: QuotaPayload[], failures: ReadonlyMap<string, unknown> = new Map()): CliProxyAccountQuota {
	const subscriptionState = openCodeSubscriptionState(payloadById(payloads, "go-status"));
	if (subscriptionState === "canceled") {
		return {
			provider: "opencode-go",
			plan: null,
			subscription_expires_at: null,
			windows: [],
			balances: [],
			subscription_state: "canceled",
			fetched_at: new Date().toISOString(),
		};
	}
	const usage = recordOf(recordOf(payloadById(payloads, "usage"))?.["usage"]);
	if (!usage) {
		const failure = failures.get("usage");
		if (failure !== undefined) {
			throw failure;
		}
		throw ApiError.unavailable("OpenCode Go 额度响应无效");
	}
	const buckets: Record<string, unknown>[] = [];
	for (const windowName of OPENCODE_USAGE_WINDOWS) {
		const window = recordOf(usage[windowName]);
		const percent = numberValue(window?.["percent"]);
		if (!window || percent === undefined || percent < 0 || percent > 100) {
			continue;
		}
		const resetsAt = isoTimestamp(textOf(window["resetsAt"]));
		buckets.push({
			window: windowName,
			remainingFraction: 1 - percent / 100,
			...(resetsAt === undefined ? {} : { resetTime: resetsAt }),
		});
	}
	if (buckets.length === 0) {
		throw ApiError.unavailable("OpenCode Go 未返回可展示的订阅额度");
	}
	const normalized = normalizeCliProxyPluginQuota("opencode-go", {
		subscription: { plan: "Go" },
		groups: [{ displayName: "OpenCode Go", buckets: buckets }],
	});
	if (!normalized) {
		throw ApiError.unavailable("OpenCode Go 未返回可展示的订阅额度");
	}
	return {
		provider: "opencode-go",
		...normalized,
		...(subscriptionState === undefined ? {} : { subscription_state: subscriptionState }),
		fetched_at: new Date().toISOString(),
	};
}

/**
 * OpenKodo：`/api/plugin/usage` 响应 → 插件格式的 quota 结构 → 现有归一化函数。
 *
 * 三个窗口都是套餐额度的已用百分比：5 小时与 7 天是固定块，月度按
 * `period_end` 重置。上游同时给了 `*_used_pct` 与微美元金额，新服务端以百分比
 * 为准，旧服务端缺百分比时按金额现算（与官方插件同一口径）。百分比截断到两位
 * 小数，不把额度显示美元余额——每个模型的月度上限互不相同，金额不是共享余额。
 * @param payloads - 已收集的响应
 * @returns 归一化后的额度
 * @throws ApiError 响应缺少窗口或无法归一化时抛出
 */
function normalizeOpenKodoQuota(payloads: QuotaPayload[]): CliProxyAccountQuota {
	const usage = recordOf(payloadById(payloads, "usage"));
	if (!usage) {
		throw ApiError.unavailable("OpenKodo 额度响应无效");
	}
	const buckets: Record<string, unknown>[] = [];
	const addBucket = (window: string, usedPercent: number | undefined, resetsAt: string | undefined): void => {
		if (usedPercent === undefined) {
			return;
		}
		const clamped = Math.max(0, Math.min(100, usedPercent));
		buckets.push({
			window: window,
			remainingFraction: (100 - clamped) / 100,
			...(resetsAt === undefined ? {} : { resetTime: resetsAt }),
		});
	};
	const sharePercent = (pctField: string, usedField: string, limitField: string): number | undefined => {
		const direct = numberValue(usage[pctField]);
		if (direct !== undefined) {
			return direct;
		}
		const used = numberValue(usage[usedField]) ?? 0;
		const limit = numberValue(usage[limitField]) ?? 0;
		return limit > 0 ? (100 * used) / limit : undefined;
	};
	const fiveHoursMs = 5 * 60 * 60 * 1000;
	const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
	addBucket(
		"rolling",
		sharePercent("window_5h_used_pct", "cost_5h_micros", "credits_per_5h_micros"),
		openKodoResetTime(usage["resets_5h_at"]) ?? addDuration(openKodoResetTime(usage["oldest_5h"]), fiveHoursMs),
	);
	addBucket(
		"weekly",
		sharePercent("window_7d_used_pct", "cost_7d_micros", "credits_per_week_micros"),
		openKodoResetTime(usage["resets_7d_at"]) ?? addDuration(openKodoResetTime(usage["oldest_7d"]), sevenDaysMs),
	);
	const included = numberValue(usage["credits_included_micros"]) ?? 0;
	const remaining = numberValue(usage["credits_remaining_micros"]) ?? 0;
	const planPercent = numberValue(usage["plan_used_pct"]) ?? (included > 0 ? (100 * (included - remaining)) / included : undefined);
	addBucket("monthly", planPercent, openKodoResetTime(usage["period_end"]));
	if (buckets.length === 0) {
		throw ApiError.unavailable("OpenKodo 未返回可展示的订阅额度");
	}
	const plan = textOf(usage["plan"]);
	const normalized = normalizeCliProxyPluginQuota("openkodo", {
		subscription: plan === undefined ? {} : { plan: plan },
		groups: [{ displayName: "OpenKodo", buckets: buckets }],
	});
	if (!normalized) {
		throw ApiError.unavailable("OpenKodo 未返回可展示的订阅额度");
	}
	const email = textOf(usage["email"]);
	return {
		provider: "openkodo",
		...normalized,
		...(email === undefined ? {} : { email: email }),
		fetched_at: new Date().toISOString(),
	};
}

/**
 * 解析 OpenKodo 的时间字段：ISO 字符串、秒级或毫秒级时间戳。
 * @param value - 上游时间字段
 * @returns ISO 字符串；缺失、零值或非法时 undefined
 */
function openKodoResetTime(value: unknown): string | undefined {
	if (value === null || value === undefined || value === "") {
		return undefined;
	}
	let millis: number;
	if (typeof value === "number" || /^\d+$/.test(String(value).trim())) {
		const numeric = Number(value);
		if (!Number.isFinite(numeric) || numeric <= 0) {
			return undefined;
		}
		millis = numeric < 1e12 ? numeric * 1000 : numeric;
	} else {
		millis = Date.parse(String(value));
	}
	if (!Number.isFinite(millis)) {
		return undefined;
	}
	const date = new Date(millis);
	return Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1 ? undefined : date.toISOString();
}

/**
 * 在时间上加一段时长。
 * @param start - ISO 起点
 * @param durationMs - 时长（毫秒）
 */
function addDuration(start: string | undefined, durationMs: number): string | undefined {
	if (start === undefined) {
		return undefined;
	}
	return new Date(Date.parse(start) + durationMs).toISOString();
}

/**
 * 按 id 取一条响应体。
 * @param payloads - 已收集的响应
 * @param id - 请求 id
 * @returns 响应体；没有该 id 时为 undefined
 */
function payloadById(payloads: readonly QuotaPayload[], id: string): unknown {
	return payloads.find((payload) => payload.id === id)?.body;
}

/**
 * 把毫秒时间戳转成 ISO 字符串。
 * @param value - 毫秒时间戳
 * @returns ISO 字符串；缺失或非法时为 undefined
 */
function isoTimestampFromMillis(value: number | undefined): string | undefined {
	if (value === undefined || value <= 0) {
		return undefined;
	}
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * 把上游时间字符串转成 ISO 字符串。
 * @param value - 原始时间字符串
 * @returns ISO 字符串；缺失或无法解析时为 undefined
 */
function isoTimestamp(value: string | undefined): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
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
 * 把未知错误转成可展示的原因，不回显请求头。
 * @param error - 捕获到的错误
 */
function describeFailure(error: unknown): string {
	if (error instanceof Error) {
		if (error.name === "AbortError") {
			return "请求超时";
		}
		return error.message.trim().length > 0 ? error.message : error.name;
	}
	return "网络请求失败";
}

/**
 * 把上游错误响应压成一行摘要。
 *
 * 上游的额度接口用 401/403/400 加一段 JSON 说明原因（例如 Codex 的
 * `{"code":"token_expired","message":"…"}`）。只报「HTTP 401」无法区分凭据过期、
 * 账号被停用与端点打错，而这三者的处理方式完全不同，所以把正文摘要带上。
 *
 * 正文可能回显凭据，先按本次凭据脱敏再截断；读正文失败不影响原始错误。
 * @param response - 非 2xx 响应
 * @param credential - 本次请求使用的凭据；用于脱敏
 * @returns 单行摘要；正文为空时为 undefined
 */
export async function describeQuotaFailureResponse(response: Response, credential: string): Promise<string | undefined> {
	const text = await response.text().catch(() => "");
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length === 0) {
		return undefined;
	}
	const redacted = credential.trim().length === 0 ? compact : compact.split(credential.trim()).join("[redacted]");
	return redacted.length <= QUOTA_ERROR_DETAIL_LIMIT ? redacted : `${redacted.slice(0, QUOTA_ERROR_DETAIL_LIMIT)}…`;
}
