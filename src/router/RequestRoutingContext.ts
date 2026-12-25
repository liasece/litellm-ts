/**
 * 请求级路由决策作用域。
 *
 * 为什么不能把决定放在 FallbackHandler 里：路由配置按请求生成快照
 * （`Router.createRuntimeSnapshot`），FallbackHandler 每个请求都是新实例，
 * 无法承载「上一次会话选了哪个目标」这种跨请求状态。
 *
 * 这里只放「本次请求内必须保持一致」的东西：
 *   - 会话键：别名目标分配与会话亲和都以它为准；
 *   - alias → 目标 的本次决定：同一次请求里解析、计划展开、fallback 展开会多次查询
 *     同一个别名，必须拿到同一个目标，否则计划里的候选顺序与实际尝试的模型会对不上；
 *   - 分配规则：随请求传给下游订阅账号调度，让账号层做同一种分配。
 *
 * 作用域边界与 `AppliedFeatures`、`UpstreamExchange` 一致，由 main.ts 的中间件建立。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelGroupAliasAllocation } from "../shared/ModelGroupAlias";

/** 一次请求内的路由决策上下文。 */
export interface RequestRoutingContext {
	/** 会话键；空字符串表示无法识别会话（此时不做亲和，也不记亲和）。 */
	readonly sessionKey: string;
	/** 本次请求已经决定的 alias → 目标，避免同一别名在请求内被分配到不同上游。 */
	readonly aliasTargets: Map<string, string>;
	/** 客户端断开时终止本轮和后续上游调用，不进入模型参数。 */
	readonly clientSignal?: AbortSignal;
	/** 本次请求命中的非默认目标分配规则，随内部请求信息传给订阅账号调度。 */
	aliasAllocation?: ModelGroupAliasAllocation;
	/**
	 * 在途日志并发状态通知器。并发限制把请求挡在队列里时，日志行要能从
	 * 「进行中」切到「排队中」，拿到名额后再切回去；实现由记账用例在请求级登记后装上。
	 */
	concurrencyReporter?: (state: RequestConcurrencyState) => void | Promise<void>;
}

/** 在途请求在日志里的并发状态：排队等待或已经拿到名额执行。 */
export type RequestConcurrencyState = "in_progress" | "queued";

/** 会话键保留长度上限：键只用于内存索引，超长内容没有区分度却会放大内存占用。 */
const SESSION_KEY_MAX_LENGTH = 512;

const contexts = new AsyncLocalStorage<RequestRoutingContext>();

/**
 * 只保留可比较的短键；空白内容视为「无会话」。
 * @param sessionKey - 原始会话键
 */
function normalizeSessionKey(sessionKey: string | undefined): string {
	if (typeof sessionKey !== "string") {
		return "";
	}
	const trimmed = sessionKey.trim();
	return trimmed.length > SESSION_KEY_MAX_LENGTH ? trimmed.slice(0, SESSION_KEY_MAX_LENGTH) : trimmed;
}

/**
 * 在请求级路由上下文中执行回调。
 * @template T - 回调返回类型
 * @param sessionKey - 已解析的会话键（见 `resolveSessionKey`）
 * @param callback - 请求处理逻辑
 */
export function runWithRequestRoutingContext<T>(sessionKey: string | undefined, callback: () => T): T {
	const context: RequestRoutingContext = { sessionKey: normalizeSessionKey(sessionKey), aliasTargets: new Map() };
	return contexts.run(context, callback);
}

/** 当前请求的路由上下文；不在请求作用域内（后台任务、健康检查）时为 undefined。 */
export function currentRequestRoutingContext(): RequestRoutingContext | undefined {
	return contexts.getStore();
}

/**
 * 为当前调用及内置能力的嵌套请求绑定同一个下游信号。单个候选结束不能反向取消调用方。
 * @template T - 回调结果
 * @param clientSignal - 当前下游连接的取消信号
 * @param callback - 请求的路由与消费
 */
export function runWithClientSignal<T>(clientSignal: AbortSignal, callback: () => T): T {
	const current = contexts.getStore() ?? { sessionKey: "", aliasTargets: new Map<string, string>() };
	return contexts.run({ ...current, clientSignal: clientSignal }, callback);
}

/** 当前请求的会话键；无作用域或无法识别会话时为空字符串。 */
export function currentRequestSessionKey(): string {
	return contexts.getStore()?.sessionKey ?? "";
}

/**
 * 记录本次请求采用的分配规则。
 *
 * 只保留第一个非默认规则：一次请求只执行一个模型组，但展开计划时会路过多个别名；
 * 真正决定这次请求形态的是先解析到的那个，后人不能覆盖。
 * @param allocation - 别名声明的分配规则
 */
export function noteRequestAliasAllocation(allocation: ModelGroupAliasAllocation): void {
	const context = contexts.getStore();
	if (!context || context.aliasAllocation !== undefined || allocation === "ordered") {
		return;
	}
	context.aliasAllocation = allocation;
}

/** 本次请求命中的别名分配规则；没有别名或都是默认规则时为 undefined。 */
export function currentRequestAliasAllocation(): ModelGroupAliasAllocation | undefined {
	return contexts.getStore()?.aliasAllocation;
}

/**
 * 给当前请求挂上并发状态通知器；不在请求作用域内时忽略（后台任务与单元测试没有日志行）。
 * @param reporter - 状态变化时调用的异步写入函数
 */
export function setRequestConcurrencyReporter(reporter: RequestRoutingContext["concurrencyReporter"]): void {
	const context = contexts.getStore();
	if (context !== undefined) {
		context.concurrencyReporter = reporter;
	}
}

/**
 * 把并发队列状态告诉当前请求的日志行。
 *
 * 通知是旁路：没有请求作用域或写入失败都不能影响并发名额的分配。
 * @param state - 请求现在排队还是已拿到名额
 */
export async function reportRequestConcurrencyState(state: RequestConcurrencyState): Promise<void> {
	const reporter = contexts.getStore()?.concurrencyReporter;
	if (reporter === undefined) {
		return;
	}
	await reporter(state);
}
