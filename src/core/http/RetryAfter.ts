/** 用户请求等待重试的上限不适用于后台冷却或客户端收到的重试提示。 */
export const MAX_RETRY_WAIT_SECONDS = 60;

/**
 * Retry-After 是完整的正整数秒或 HTTP 日期。拒绝数字前缀和无效值，避免将无关文本解释为退避指令。
 * @param header - 上游 Retry-After
 * @param maxSeconds - 当前用途允许的最大等待秒数
 */
export function parseRetryAfterSeconds(header: string, maxSeconds = MAX_RETRY_WAIT_SECONDS): number | null {
	const value = header.trim();
	const now = Date.now();
	const seconds = /^\d+$/.test(value) ? Number(value) : /^[a-z]{3}/i.test(value) ? (Date.parse(value) - now) / 1000 : NaN;
	// 管理面会把冷却截止时间格式化为 ISO 日期，不接受超出 Date 表示范围的上游值。
	return seconds > 0 && seconds <= maxSeconds && Number.isFinite(new Date(now + seconds * 1000).getTime()) ? seconds : null;
}

/**
 * 只保留上游明确要求的等待秒数，避免把完整响应头写入异常。
 * @param headers - 上游响应头
 */
export function retryAfterSeconds(headers: Headers): number | undefined {
	const raw = headers.get("retry-after");
	const seconds = raw ? parseRetryAfterSeconds(raw, Number.POSITIVE_INFINITY) : null;
	return seconds === null ? undefined : Math.ceil(seconds);
}
