import { ApiError } from "./ApiError";
const DURATION_UNIT_SECONDS: Readonly<Record<string, number>> = {
	s: 1,
	m: 60,
	h: 3600,
	d: 86400,
	w: 604800,
};

/**
 * 解析 Python duration 字符串（"30d"/"1h"/"15m"/"10s"/"2w"）为 expires 时刻。
 * 对齐 litellm/litellm_core_utils/duration_parser.py；非法格式抛 400。
 * @param duration - 请求体 duration 字段
 * @param now - 生成基准时间
 * @throws 当 duration 格式非法时抛 400 `ApiError`
 */
export function resolveExpiresFromDuration(duration: string, now: Date): Date {
	const match = /^(\d+)(mo|s|m|h|d|w)$/.exec(duration.trim());
	if (!match) {
		throw ApiError.badRequest(`Invalid duration format: ${duration}`);
	}
	const value = Number(match[1]);
	const unit = match[2]!;
	if (unit === "mo") {
		// 日历月加算（对齐 Python duration_in_seconds 的 mo 分支）
		const expires = new Date(now.getTime());
		expires.setMonth(expires.getMonth() + value);
		return expires;
	}
	return new Date(now.getTime() + value * DURATION_UNIT_SECONDS[unit]! * 1000);
}
