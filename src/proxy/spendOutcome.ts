import { isClientAbortError } from "../router/ProviderRequestExecutor";
import { SpendLogStatus } from "../types/spend";

/** 失败请求落账时要写的状态与元数据；直接展开进 settle / fail 的参数。 */
export interface FailureSpendOutcome {
	/** 写进 SpendLog 的终态：客户端断开是 aborted，其余是 failure。 */
	readonly status: SpendLogStatus.Aborted | SpendLogStatus.Failure;
	/** 追加到 metadata 的字段；failure 不需要额外标记时为 undefined。 */
	readonly metadataOverrides?: Readonly<Record<string, unknown>>;
}

/**
 * 判断一次失败该记成 aborted 还是 failure。
 *
 * 客户端关页面、取消请求、网络中断都会让在途的上游请求以 AbortError 结束。这类请求
 * 没有服务端故障，也不该算进失败率；Responses 路径已经按 aborted 落账并写
 * termination_reason，这里给 Anthropic 与 Chat 路径同一套判据，避免同一种断开在两个
 * 协议上得到两种结论。上游超时走 TimeoutError，连接重置走 TypeError，都不受影响。
 * @param error - 本次请求最终要透传给调用方的错误
 */
export function failureSpendOutcome(error: unknown): FailureSpendOutcome {
	if (!isClientAbortError(error)) {
		return { status: SpendLogStatus.Failure };
	}
	// termination_reason 是 aborted 行的来源标记：网关重启回收也写 aborted，
	// 只靠状态无法区分「客户端走了」和「进程重启了」。
	return {
		status: SpendLogStatus.Aborted,
		metadataOverrides: { termination_reason: "client_disconnected" },
	};
}
