/**
 * 判断错误是否为"调用方主动中止"（客户端断开/上层取消）而非服务端故障。
 *
 * 这类错误会沿链路上抛，但语义是"请求方不要了"，不属于本服务的逻辑错误；
 * 日志应按 info 记录，避免把取消刷成告警。
 * @param error - 待判定的错误
 */
export function isClientAbortError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) {
		return false;
	}
	const candidate = error as { name?: unknown; stage?: unknown };
	// createUpstreamAbortError 会额外打 stage，其他路径只看 name。
	return candidate.name === "AbortError";
}
