import { redactErrorPayload } from "../core/api/redactConfiguredSecrets";
import { withoutFallbackTiming } from "../observability/FallbackTiming";
import { AsyncLocalStorage } from "node:async_hooks";
import { createModelResolutionTraceCollector, type ModelResolutionTraceCollector } from "./ModelResolutionTrace";
import { runWithAppliedFeatures } from "./AppliedFeatures";
import type { UpstreamErrorRecord, UpstreamLogContext } from "../types/upstreamLog";

import type { UpstreamIdentity } from "./UpstreamKeyIdentity";

/**
 * 请求作用域内的上游交换旁路通道。
 *
 * 上游请求/响应详情是诊断数据，不参与客户端响应、计费或重试决策。历史实现把它挂在
 * 返回值对象的不可枚举 Symbol 上，任何重建结果对象的中间层（能力循环累积、
 * 对象展开、Object.fromEntries）都会静默丢掉它，SpendLog 于是只剩 下游 请求。
 *
 * 现在改为按请求作用域记录：传输层写入最近一次真实上游交换，日志层读取它。
 * 业务结果对象不再承载诊断状态，中间层怎么复制都不会影响观测。
 */
/**
 * 上游交换的只读观察者；在通道状态推进后同步调用，异常不影响请求。
 *
 * 入参是通道当前「最近一次真实交换」并与当前身份合并过；纯 alias 解析等还没有任何
 * 上游交换的推进传 undefined，观察者据此只补写路由事实（执行模型名、解析链、账号），
 * 不伪造上游请求与响应。
 *
 * 之所以让观察者接收三种推进而不只是上游交换：在途日志要反映「此刻已经确定的执行模型」，
 * 而 alias 解析、fallback 决策与订阅换号都发生在交换之外，等待下一次交换会把行滞留在
 * 客户端请求的别名上。
 */
export type UpstreamExchangeObserver = (context: UpstreamLogContext | undefined) => void;

/** 详细错误正文与列表摘要分开存储，只在上游日志开关开启时写入详情。 */
interface UpstreamErrorEvent {
	readonly status_code: number;
	readonly model?: string;
	readonly body: unknown;
}

interface UpstreamExchangeChannel {
	/** 当前作用域最近一次真实上游交换。 */
	latest?: UpstreamLogContext;
	/** 请求内观测到的全部上游错误，按发生顺序；重试与 fallback 的错误都要保留。 */
	errors?: UpstreamErrorRecord[];
	errorEvents?: UpstreamErrorEvent[];
	/** 同一帧可能先后被订阅桥、协议转换器与路由看见，保留最早的原始形状。 */
	failedResponse?: UpstreamLogContext["response"];
	/** 请求级观察者，用于把已确定的上游信息补写进在途日志。 */
	observer?: UpstreamExchangeObserver;
	/** 请求级路由解析轨迹，供观察者读取当前进度。 */
	resolutionTrace?: ModelResolutionTraceCollector;
	/** 当前实际使用的上游 key 与账号；重试/换号时覆盖。 */
	identity?: UpstreamIdentity;
}

function firstString(...values: unknown[]): string | undefined {
	for (const value of values) {
		if (typeof value === "string" && value.trim().length > 0) {
			return value;
		}
	}
	return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * 流式终态事件或传输层可能把响应体留成 JSON 字符串，读取前先尝试解析。
 * @param value - 上游响应体原文
 */
function parseBody(value: unknown): unknown {
	if (typeof value !== "string") {
		return value;
	}
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return value;
	}
}

/**
 * 从一次上游交换中提取错误摘要；成功交换返回 undefined。
 * @param context - 传输层记录的上游请求/响应上下文
 */
export function describeUpstreamError(context: UpstreamLogContext): UpstreamErrorRecord | undefined {
	const response = context.response;
	if (response === undefined) {
		return undefined;
	}
	const body = parseBody(response.body);
	const bodyRecord = asRecord(body);
	const rawError = bodyRecord?.["error"] ?? asRecord(bodyRecord?.["response"])?.["error"];
	const error = asRecord(rawError);
	const errorCode = error?.["code"];
	const type =
		firstString(
			error?.["type"],
			errorCode !== undefined && typeof errorCode !== "object" ? String(errorCode) : undefined,
			bodyRecord?.["type"],
		) ?? "upstream_error";
	const message = firstString(
		error?.["message"],
		error?.["msg"],
		error?.["errorMsg"],
		typeof rawError === "string" ? rawError : undefined,
		error?.["error_message"],
		asRecord(error?.["error"])?.["message"],
		bodyRecord?.["message"],
		bodyRecord?.["errorMsg"],
	);
	if (message === undefined || (response.status_code < 400 && error === undefined && typeof rawError !== "string")) {
		return undefined;
	}
	return {
		url: context.request.url,
		status_code: response.status_code,
		type: type,
		message: message.slice(0, 2_000),
	};
}

const channels = new AsyncLocalStorage<UpstreamExchangeChannel>();

/**
 * 在独立的上游交换作用域内执行。
 *
 * 用于两类边界：每个 HTTP 请求一个作用域（由 `upstreamExchangeScope` 中间件建立），
 * 以及内置能力的 worker 调用一个子作用域，避免内部调用覆盖外层请求记录的上游交换。
 * @template T - 回调返回类型
 * @param callback - 在该作用域内执行的逻辑
 */
export function runWithUpstreamExchangeScope<T>(callback: () => T): T {
	return channels.run({}, callback);
}

/**
 * 把当前身份合并进交换上下文。
 *
 * 身份是请求级的，可能比某次 context 更晚确定（尤其是订阅换 token 后重试）；
 * latest 始终以通道当前身份为准，避免日志上下文与关联表读到不同轮次。
 * @param context - 传输层记录的上游交换
 * @param identity - 当前身份；undefined 表示本请求没有可记录身份
 */
function applyIdentity(context: UpstreamLogContext, identity: UpstreamIdentity | undefined): UpstreamLogContext {
	// 没有身份且上下文本来就没有身份时保留原对象：上游交换的读取方常按引用比对。
	if (identity === undefined && context.upstreamKeyHash === undefined && context.upstreamAccount === undefined) {
		return context;
	}
	const { upstreamKeyHash: _keyHash, upstreamAccount: _account, ...rest } = context;
	return identity === undefined
		? rest
		: {
				...rest,
				upstreamKeyHash: identity.keyHash,
				...(identity.account === undefined ? {} : { upstreamAccount: identity.account }),
			};
}

/**
 * 记录当前实际使用的 key 指纹与账号。
 *
 * 订阅桥接层在每次 `_buildPlan` 后写入；直连在解析 deployment 时写入。
 * 重试前必须显式传 undefined 清空，避免上一账号的身份被记到新尝试上。
 *
 * 记录即通知：换号重试、凭据刷新与「清空后重新规划」都不会产生新的上游交换，
 * 但账号归因已经变了，在途日志必须在换号的那一刻跟上，而不是等本轮请求发出后才更新。
 * @param identity - 本次实际身份；undefined 清空
 */
export function recordUpstreamIdentity(identity: UpstreamIdentity | undefined): void {
	const channel = channels.getStore();
	if (channel === undefined) {
		return;
	}
	channel.identity = identity;
	if (channel.latest !== undefined) {
		channel.latest = applyIdentity(channel.latest, identity);
	}
	notifyObserver(channel);
}

/**
 * 读取当前请求实际使用的 key 指纹与账号。
 */
export function getRecordedUpstreamIdentity(): UpstreamIdentity | undefined {
	return channels.getStore()?.identity;
}

/**
 * 通知请求级观察者：通道状态已经推进，可以按最新事实补写在途日志。
 *
 * 三种事实都会带来观察者需要的新信息，因此都必须通知：真实上游交换（包含响应）、
 * 路由解析轨迹的新版本（纯 alias 展开时没有上游交换）、上游账号变化（换号重试与刷新）。
 * 只通知「交换」会让行停在客户端请求的别名上：alias 解析、fallback 决策与订阅换号
 * 都发生在交换之外，而它们在途期间就已经确定，不该等结算才出现。
 *
 * 入参是通道当前的 `latest`：观察者拿到的是最近一次真实交换加上当前身份；窗口内还没有
 * 任何交换时传 undefined，由观察者自己判断有没有可写的事实。
 * @param channel - 当前请求的上游交换通道
 */
function notifyObserver(channel: UpstreamExchangeChannel): void {
	const observer = channel.observer;
	if (observer === undefined) {
		return;
	}
	try {
		observer(channel.latest);
	} catch {
		// 观察者只做旁路记录，任何异常都不能影响真实上游调用与客户端响应。
	}
}

/**
 * 记录一次真实上游交换；没有作用域时静默忽略（后台任务、单元测试）。
 * @param context - 传输层构造的上游请求/响应上下文
 */
export function recordUpstreamExchange(context: UpstreamLogContext): void {
	const channel = channels.getStore();
	if (channel === undefined) {
		return;
	}
	// 交换与身份合并后同时作为「最近一次交换」和观察者的输入：观察者据此把账号写进在途
	// 日志，不能再把身份留到读取时才合并，否则观察者永远看不到本轮账号。
	const latest = applyIdentity(
		context.spendInfo === undefined && channel.latest?.spendInfo !== undefined
			? { ...context, spendInfo: channel.latest.spendInfo }
			: context,
		channel.identity,
	);
	channel.latest = latest;
	const summary = describeUpstreamError(latest);
	if (latest.response?.body != null && (latest.response.status_code >= 400 || summary !== undefined)) {
		rememberErrorEvent(channel, latest, latest.response.body);
	}
	appendErrorSummary(channel, summary);
	notifyObserver(channel);
}

function rememberErrorEvent(channel: UpstreamExchangeChannel, context: UpstreamLogContext, body: unknown): void {
	const response = context.response;
	if (!response || response === channel.failedResponse) {
		return;
	}
	channel.failedResponse = response;
	const model = firstString(asRecord(context.request.body)?.["model"], context.spendInfo?.deploymentModel);
	(channel.errorEvents ??= []).push({ status_code: response.status_code, model: model, body: body });
}

/**
 * HTTP 200 只确定了响应头。错误事件到来时在协议翻译前补全此次交换，后续换模型仍能回查。
 * @param payload - 上游错误帧的原始数据
 */
export function recordUpstreamStreamError(payload: Record<string, unknown>): void {
	const channel = channels.getStore();
	const context = channel?.latest;
	if (!channel || !context?.response || channel.failedResponse === context.response) {
		return;
	}
	const body = redactErrorPayload(payload, context.request.headers);
	const updated = { ...context, response: { ...context.response, body: body } };
	channel.latest = updated;
	rememberErrorEvent(channel, updated, body);
	appendErrorSummary(channel, describeUpstreamError(updated));
}

/** 只供详细日志读取，按实际发生顺序保留各次失败。 */
export function getRecordedUpstreamErrorEvents(): readonly UpstreamErrorEvent[] {
	return channels.getStore()?.errorEvents ?? [];
}

function appendErrorSummary(channel: UpstreamExchangeChannel, error: UpstreamErrorRecord | undefined): void {
	if (error !== undefined) {
		// latest 只留最后一次交换，重试与 fallback 的中途错误会被覆盖；
		// 日志详情要在最终显示的错误下方列出全部上游错误，因此单独累积。
		const errors = (channel.errors ??= []);
		if (
			!errors.some(
				(entry) =>
					entry.url === error.url &&
					entry.status_code === error.status_code &&
					entry.type === error.type &&
					entry.message === error.message,
			)
		) {
			errors.push(error);
		}
	}
}

/**
 * 注册当前请求作用域的上游交换观察者。
 *
 * 传输层在每次记录真实上游交换后同步调用它，观察者还会在路由解析轨迹与上游账号
 * 推进时被再次调用，调用方据此把已经确定的上游信息补写进在途日志。子作用域
 * （内置能力调用）不会继承观察者，内部调用的上游交换仍只归它自己的审计日志。
 * @param observer - 通道状态推进后执行的旁路逻辑
 * @returns 当前不在请求作用域内时返回 false
 */
export function observeUpstreamExchange(observer: UpstreamExchangeObserver): boolean {
	const channel = channels.getStore();
	if (channel === undefined) {
		return false;
	}
	channel.observer = observer;
	return true;
}

/**
 * 发布当前请求的路由解析轨迹，供上游交换观察者读取最新进度。
 *
 * 发布即通知：endpoint 把轨迹容器在建立请求作用域时发布一次，之后每次向同一容器追加
 * 都会重新发布，观察者因此能在 alias 展开、fallback 决策真正发生时补写，而不是等到
 * 下一次上游交换（纯 alias 解析可能整条请求只有一次交换，甚至没有交换）。
 * @param collector - endpoint 持有的请求级可变轨迹容器
 */
export function publishModelResolutionTrace(collector: ModelResolutionTraceCollector): void {
	const channel = channels.getStore();
	if (channel === undefined) {
		return;
	}
	channel.resolutionTrace = collector;
	notifyObserver(channel);
}

/**
 * 读取当前请求已发布的路由解析轨迹。
 * @returns 尚未开始路由解析时返回 undefined
 */
export function getRecordedModelResolutionTrace(): ModelResolutionTraceCollector | undefined {
	return channels.getStore()?.resolutionTrace;
}

/**
 * 创建请求级路由解析轨迹并立即发布到当前请求作用域。
 *
 * `Router._executeWithFallback` 会在每次尝试前发布自己持有的轨迹，但 endpoint 自己的
 * fallback 循环（流式 chat、/v1/messages、embeddings）不经过它：只创建不发布的轨迹会让
 * 上游交换观察者读不到进度，在途日志因此缺 `fallback_models` / `routing_trace`，
 * 列表里的 fallback 计数要等落账后才出现。endpoint 建立请求作用域时统一用它，
 * 之后每次向同一容器追加后重新发布，观察者就能同步看到新的解析进度。
 * @returns 已发布（无请求作用域时仅创建）的轨迹容器
 */
export function createPublishedModelResolutionTrace(): ModelResolutionTraceCollector {
	const collector = createModelResolutionTraceCollector();
	publishModelResolutionTrace(collector);
	return collector;
}

/**
 * 读取当前作用域最近一次真实上游交换。
 * @returns 尚未发起上游调用时返回 undefined
 */
export function getRecordedUpstreamExchange(): UpstreamLogContext | undefined {
	return channels.getStore()?.latest;
}

/**
 * 读取当前请求内观测到的全部上游错误（按发生顺序）。
 *
 * 返回副本，调用方修改不会影响请求作用域里的记录。
 * @returns 没有上游错误时返回空数组
 */
export function getRecordedUpstreamErrors(): UpstreamErrorRecord[] {
	return [...(channels.getStore()?.errors ?? [])];
}

/**
 * 在独立子作用域内执行一次内部能力调用，并在结束后取回它产生的上游交换。
 *
 * worker 调用属于当前请求内部的旁路调用：它必须记录到自己那行审计日志，
 * 但不能覆盖外层请求的上游交换，因此用子作用域隔离；能力账本按同一理由隔离——
 * worker 自己的 alias / override / 档位注入不属于用户的这次请求。
 * @template T - 内部调用返回类型
 * @param callback - 发起内部上游调用的逻辑
 */
export async function captureUpstreamExchange<T>(
	callback: () => Promise<T>,
): Promise<{ result: T; context: UpstreamLogContext | undefined; identity: UpstreamIdentity | undefined }> {
	return withoutFallbackTiming(() =>
		channels.run({}, () =>
			// 能力账本在同一边界开子作用域：内部调用自己的 alias / override / 档位注入
			// 不能记到外层用户请求上，否则审计行的路由会被写成主请求的能力。
			runWithAppliedFeatures(async () => {
				const channel = channels.getStore();
				const result = await callback();
				return { result: result, context: channel?.latest, identity: channel?.identity };
			}),
		),
	);
}
