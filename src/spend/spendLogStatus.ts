import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

const CLIENT_ABORT_ERROR_TYPE = "AbortError";
const CLIENT_ABORT_ERROR_MESSAGE = "client aborted";

/**
 * Anthropic 与 Chat 在客户端断开时写入的原因。
 *
 * 流式路径会把这段原因包进「上游请求已取消：……（上游地址）」，所以只能按片段匹配。
 */
const CLIENT_ABORT_MESSAGE_FRAGMENT = "客户端在响应完成前断开连接";

/**
 * 判断一条 AbortError 的消息是否明确说明「客户端走了」。
 *
 * 只认明确的断开说明：上游超时、订阅续期超时也会抛 AbortError，它们必须继续算失败，
 * 不能因为错误类型相同就被归到 aborted。
 * @param message - 持久化的 error_information.error_message
 */
function isClientAbortMessage(message: unknown): boolean {
	return typeof message === "string" && (message === CLIENT_ABORT_ERROR_MESSAGE || message.includes(CLIENT_ABORT_MESSAGE_FRAGMENT));
}

/**
 * Recognize the gateway's historical client-disconnect errors.
 * A bare AbortError can also be an upstream timeout and must remain a failure.
 * @param metadata - Persisted metadata; only JSON objects participate in SQL filtering.
 */
export function isLegacyClientAbort(metadata: unknown): boolean {
	if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
		return false;
	}
	const record = metadata as Record<string, unknown>;
	if (record["termination_reason"] !== undefined && record["termination_reason"] !== null) {
		return false;
	}
	const error = record["error_information"];
	if (error === null || typeof error !== "object" || Array.isArray(error)) {
		return false;
	}
	const information = error as Record<string, unknown>;
	return information["error_type"] === CLIENT_ABORT_ERROR_TYPE && isClientAbortMessage(information["error_message"]);
}

/**
 * Use the same effective status for historical rows, filters and page counts.
 * @param status - Stored status column or metadata status expression.
 * @param metadata - JSONB metadata; object field lookups on scalar values return NULL.
 */
export function spendLogStatusSql(status: SQLWrapper, metadata: SQLWrapper): SQL<string | null> {
	return sql<string | null>`CASE
		WHEN ${status} = 'failure'
			AND (${metadata})->>'termination_reason' IS NULL
			AND (${metadata})->'error_information'->>'error_type' = ${CLIENT_ABORT_ERROR_TYPE}
			AND (
				(${metadata})->'error_information'->>'error_message' = ${CLIENT_ABORT_ERROR_MESSAGE}
				OR (${metadata})->'error_information'->>'error_message' LIKE ${`%${CLIENT_ABORT_MESSAGE_FRAGMENT}%`}
			)
		THEN 'aborted'
		ELSE ${status}
	END`;
}
