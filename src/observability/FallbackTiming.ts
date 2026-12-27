/**
 * 一次逻辑选路可以跨多个模型，也可能在同一订阅部署内换号。调度器掌握候选、退避和
 * 流内结论，传输层才知道真正发了几次请求。两者共享同一条时间轴，不能把逐跳轨迹的
 * 行数当作外呼次数，也不能用响应头耗时之和代替首内容前的串行等待。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { FallbackAttemptTiming, FallbackTimingSnapshot } from "../types/routingTrace";
import { round1 } from "./Timing";

type SkipReason = NonNullable<FallbackAttemptTiming["reason"]>;
type Outcome = FallbackAttemptTiming["outcome"];

/** 传输层记录持续更新，按引用读取响应头和结束时刻，不复制请求或响应正文。 */
interface HttpSample {
	readonly startedAt: number;
	readonly headersAt?: number;
	readonly endedAt?: number;
	readonly statusCode?: number;
	readonly outcome: "pending" | "ok" | "error";
}

interface Entry {
	readonly model: string;
	readonly start: number;
	readonly http?: HttpSample;
	end?: number;
	status?: number;
	outcome?: Outcome;
	reason?: SkipReason;
}

interface RequestWindow {
	readonly start: number;
	active?: FallbackTiming;
	firstContent?: number;
}

interface Candidate {
	readonly model: string;
	readonly start: number;
	latest?: Entry;
}

const contexts = new AsyncLocalStorage<{ request: RequestWindow; candidate?: Candidate }>();
const MAX_ENTRIES = 32;

/**
 * 账单计时独立于指标开关，复用请求轨迹的单调时钟起点。
 * @template T - 处理结果
 * @param start - 请求到达时刻
 * @param callback - 本次请求
 */
export function runWithFallbackTiming<T>(start: number, callback: () => T): T {
	return contexts.run({ request: { start: start } }, callback);
}

/**
 * 内置能力的独立审计与后台探测不能覆盖主请求的时序。
 * @template T - 调用结果
 * @param callback - 旁路调用
 */
export function withoutFallbackTiming<T>(callback: () => T): T {
	return contexts.exit(callback);
}

/** 一轮推理只创建一次，重试、模型切换与流内续接共用。 */
export function beginFallbackTiming(): FallbackTiming {
	const request = contexts.getStore()?.request;
	if (!request || request.firstContent !== undefined) {
		return inactive;
	}
	const timing = new FallbackTiming(request);
	request.active = timing;
	return timing;
}

/** 调度器只在实际调用候选时打开这个边界，没有选到部署时不会产生网络样本。 */
export function trackingFallbackHttp(): boolean {
	const scope = contexts.getStore();
	return scope?.candidate !== undefined;
}

/**
 * 一次真实传输对应一条记录，订阅桥伪请求不经过该入口。
 * @param sample - 与请求指标共用的计时记录
 */
export function noteFallbackHttp(sample: HttpSample): void {
	const scope = contexts.getStore();
	if (scope?.candidate) {
		scope.request.active?.http(scope.candidate, sample);
	}
}

/**
 * 订阅桥可以在同一候选内处理错误信封并换号，调度器只会拿到最后一份结果。
 * @param status - 上游错误信封的等价状态
 */
export function noteFallbackHttpFailure(status: number): void {
	const scope = contexts.getStore();
	if (scope?.candidate?.latest?.http) {
		scope.request.active?.failure(status);
	}
}

/**
 * 写出思考内容后仍可能切换候选。冻结当时的外呼，后续尝试只计耗时，不再增加首字等待。
 * @param at - 写出首内容时的单调时钟
 */
export function noteFallbackContent(at: number): void {
	const request = contexts.getStore()?.request;
	if (request && request.firstContent === undefined) {
		request.firstContent = at;
		request.active?.markContent();
	}
}

/** 结算时明确区分流式完成、整包返回、失败与调用方取消。 */
export interface FallbackSettlement {
	/** 客户端按流式读取响应。 */
	readonly stream: boolean;
	/** 最终账单状态。 */
	readonly status: string;
}

/**
 * 只读取当前请求的最后一轮主模型执行，工具调用和此前完整响应不参与本轮差值。
 * @param settlement - 主请求结算状态
 */
export function snapshotFallbackTiming(settlement: FallbackSettlement): FallbackTimingSnapshot | undefined {
	return contexts.getStore()?.request.active?.snapshot(settlement);
}

/** 选路执行器持有的请求级计时器。仅保存固定数量的模型名和时刻。 */
export class FallbackTiming {
	private readonly _entries: Entry[] = [];
	private _truncated = false;
	private _firstHttp?: number;
	private _current?: Candidate;
	private _delivered?: Entry;

	constructor(private readonly _request?: RequestWindow) {}

	/** 记住首内容由哪一笔外呼产生。后续该外呼仍可能因流内错误而标记为失败。 */
	markContent(): void {
		const latest = this._current?.latest;
		if (latest?.http?.outcome === "ok" && !latest.outcome) {
			this._delivered = latest;
		}
	}

	private _append(entry: Entry): void {
		if (this._entries.length >= MAX_ENTRIES) {
			// 保留第一条与最近的若干条，真实首次外呼时间单独保留，截断不会缩短总等待。
			this._entries.splice(1, 1);
			this._truncated = true;
		}
		this._entries.push(entry);
	}

	/**
	 * 把一次候选的真实外呼归到部署，异步流在返回后仍可通过 failure 修正结论。
	 * @template T - 调用结果
	 * @param model - 已解析的部署名
	 * @param callback - 本次候选调用
	 * @throws {Error} 业务异常原样上抛
	 */
	async run<T>(model: string, callback: () => Promise<T>): Promise<T> {
		const request = this._request;
		if (!request) {
			return withoutFallbackTiming(callback);
		}
		const candidate: Candidate = { model: model, start: performance.now() };
		this._current = candidate;
		try {
			return await contexts.run({ request: request, candidate: candidate }, callback);
		} catch (error) {
			if (this._current === candidate) {
				this.failure(undefined, (error as { name?: unknown } | null)?.name === "AbortError");
			}
			throw error;
		}
	}

	/**
	 * 实际外呼开始。候选内部发生账号切换或协议降级时，上一笔没有交付答案。
	 * @param candidate - 当前候选
	 * @param sample - 传输层计时
	 */
	http(candidate: Candidate, sample: HttpSample): void {
		if (candidate !== this._current) {
			return;
		}
		if (candidate.latest && !candidate.latest.outcome) {
			candidate.latest.outcome = "failure";
		}
		this._firstHttp ??= sample.startedAt;
		candidate.latest = { model: candidate.model, start: sample.startedAt, http: sample };
		this._append(candidate.latest);
	}

	/**
	 * HTTP 200 之后仍可能发生流内错误。重复报告只补全等价状态和取消判定。
	 * @param statusCode - 等价状态，未知时保留传输状态
	 * @param aborted - 已确认是调用方取消
	 * @param reason - 没有发出 HTTP 时的本地原因
	 */
	failure(statusCode?: number, aborted = false, reason?: SkipReason): void {
		const candidate = this._current;
		if (!candidate) {
			return;
		}
		if (!candidate.latest) {
			candidate.latest = { model: candidate.model, start: candidate.start, outcome: "skipped" };
			this._append(candidate.latest);
		}
		const entry = candidate.latest;
		entry.end ??= performance.now();
		if (aborted || entry.outcome === "aborted") {
			entry.outcome = "aborted";
		} else if (entry.http) {
			entry.outcome = "failure";
		} else {
			entry.reason = reason ?? entry.reason ?? "local_failure";
		}
		if (
			entry.outcome === "failure" &&
			statusCode !== undefined &&
			Number.isInteger(statusCode) &&
			statusCode >= 400 &&
			statusCode <= 599
		) {
			entry.status ??= statusCode;
		}
	}

	/**
	 * 无可用部署时不发外呼，也不虚构一笔上游错误。
	 * @param model - 跳过的部署或逻辑模型
	 * @param reason - 跳过原因
	 */
	skip(model: string, reason: SkipReason = "no_available_deployment"): void {
		if (!this._request) {
			return;
		}
		this._current = undefined;
		const now = performance.now();
		this._append({ model: model, start: now, end: now, outcome: "skipped", reason: reason });
	}

	/**
	 * 退避计入真实经过的时长，包括提前取消的等待，不能用配置值代替。
	 * @template T - 等待操作的返回值
	 * @param model - 等待重试的部署
	 * @param callback - 等待操作
	 */
	async backoff<T>(model: string, callback: () => Promise<T>): Promise<T> {
		if (!this._request) {
			return callback();
		}
		this._current = undefined;
		const delay: Entry = { model: model, start: performance.now(), reason: "retry_backoff", outcome: "skipped" };
		this._append(delay);
		try {
			return await callback();
		} finally {
			delay.end = performance.now();
		}
	}

	/**
	 * 首次发出到最后成功发出之间包含串行切换和退避；不包含最终模型生成首字的时间。
	 * @param settlement - 日志结算口径
	 */
	snapshot(settlement: FallbackSettlement): FallbackTimingSnapshot | undefined {
		const request = this._request;
		const last = this._entries.at(-1);
		if (!request || !last) {
			return undefined;
		}
		const attempts = this._entries.map((entry): FallbackAttemptTiming => {
			const http = entry.http;
			const status = entry.status ?? http?.statusCode;
			const delivered = entry === this._delivered ? request.firstContent : undefined;
			const cancelled = entry === last && http && (settlement.status === "aborted" || settlement.status === "cancelled");
			const outcome = entry.outcome ?? (cancelled ? "aborted" : http?.outcome === "ok" ? "success" : "failure");
			const afterContent = this._delivered && entry === last && entry !== this._delivered && http;
			const end = entry.end ?? delivered ?? (afterContent ? performance.now() : http?.endedAt) ?? performance.now();
			return {
				model: entry.model,
				start_ms: round1(Math.max(0, entry.start - request.start)),
				duration_ms: round1(Math.max(0, end - entry.start)),
				outcome: outcome,
				...(http?.headersAt === undefined ? {} : { headers_ms: round1(Math.max(0, http.headersAt - entry.start)) }),
				...(status === undefined ? {} : { status_code: status }),
				...(entry.reason === undefined ? {} : { reason: entry.reason }),
			};
		});
		const first = this._firstHttp;
		const delivered = settlement.stream ? this._delivered : undefined;
		const measured = settlement.status === "success" && delivered !== undefined && first !== undefined;
		return {
			attempts: attempts,
			...(measured ? { ttft_overhead_ms: round1(Math.max(0, delivered.start - first)) } : {}),
			...(delivered && delivered !== last && request.firstContent !== undefined
				? { first_content_ms: round1(Math.max(0, request.firstContent - request.start)) }
				: {}),
			...(this._truncated ? { truncated: true } : {}),
		};
	}
}

const inactive = new FallbackTiming();
