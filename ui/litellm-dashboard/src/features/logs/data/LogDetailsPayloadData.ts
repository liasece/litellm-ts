import { logEntrySchema, upstreamAccountSchema } from "../api/LogsSchemas";
import type { LogEntry, LogUpstreamAccount } from "../support/LogsModels";

/** Validate without replacing stable nested references on every stream patch. */
export function assertLogDetailEntry(payload: unknown): asserts payload is LogEntry {
	logEntrySchema.parse(payload);
}

const patchSchema = logEntrySchema.partial();
export const isLogDetailPatch = (value: unknown): value is Record<string, unknown> => patchSchema.safeParse(value).success;

/**
 * 解析详情负载里的最终上游账号。
 *
 * 账号只是附加信息，形状不合法时返回 undefined 让正文照常展示，不能因为一段辅助数据
 * 把整次详情读取判成非法响应。
 * @param value - 详情负载里的 `upstream_account`
 */
export function parseLogUpstreamAccount(value: unknown): LogUpstreamAccount | undefined {
	const parsed = upstreamAccountSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}
