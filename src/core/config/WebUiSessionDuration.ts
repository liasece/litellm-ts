import { ApiError } from "../api/ApiError";
import { WEBUI_SESSION_DURATION_ENV_VAR } from "../../types/webUiSession";
const DURATION_PATTERN = /^(\d+)(s|m|h|d)$/;
/**
 * 解析 LiteLLM duration：30s、30m、24h、7d。
 * @param raw - duration 配置值
 * @returns duration 秒数
 * @throws {ApiError} 配置格式非法或数值非正数
 */
export function parseSessionDuration(raw: string): number {
	const match = DURATION_PATTERN.exec(raw.trim());
	if (!match) {
		throw ApiError.unavailable(`${WEBUI_SESSION_DURATION_ENV_VAR} must use 30s, 30m, 24h, or 7d format`);
	}
	const value = Number(match[1]);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw ApiError.unavailable(`${WEBUI_SESSION_DURATION_ENV_VAR} must be positive`);
	}
	const multipliers = { s: 1, m: 60, h: 3600, d: 86400 } as const;
	return value * multipliers[match[2] as keyof typeof multipliers];
}
