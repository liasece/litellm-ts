/**
 * 健康探测失败文案 — 把异常与上游错误体整理成可展示、可持久化的单行原因。
 *
 * 主动健康检查发生在真实请求链路之外，失败原因只在这里产生一次：既写进
 * `/health` 响应的 `error`，也随 `LiteLLM_HealthCheckLatest` 落库，供徽标悬停
 * 展示。因此这里必须做到三点：
 * 1. 保留可行动的细节（异常 message、上游错误体），不能只剩异常类名；
 * 2. 用部署配置与请求头精确脱敏，错误体里回显的 key 不能进响应或数据库；
 * 3. 压成单行并截断，避免把整段上游响应塞进每一条 latest 记录。
 */

import { redactConfiguredSecrets } from "../core/api/redactConfiguredSecrets";
import { describeUpstreamErrorBody } from "./ProviderRequestExecutor";

/** 失败原因的最大字符数；超出部分截断，详情仍足以定位。 */
const MAX_DETAIL_LENGTH = 400;

/**
 * 压成单行并截断。
 * @param text - 原始文本
 */
function compact(text: string): string {
	const flattened = text.replace(/\s+/g, " ").trim();
	return flattened.length > MAX_DETAIL_LENGTH ? `${flattened.slice(0, MAX_DETAIL_LENGTH)}…` : flattened;
}

/**
 * 脱敏、压行、截断。
 * @param detail - 原始细节文本
 * @param config - 含部署凭据与请求头的配置，用于精确匹配脱敏
 */
function describe(detail: string, config: unknown): string {
	return compact(redactConfiguredSecrets(detail, config));
}

/**
 * 上游返回非 2xx 时的原因。
 *
 * 只写状态码时用户无法判断是参数、额度还是模型名的问题；这里带上已解析的错误体，
 * 并保留 `Provider returned HTTP` 前缀，和 Python 版本及既有日志检索习惯一致。
 * @param status - HTTP 状态码
 * @param body - executeProviderRequest 已解析的错误体
 * @param config - 含部署凭据与请求头的配置
 */
export function describeProbeHttpFailure(status: number, body: unknown, config: unknown): string {
	const detail = describe(describeUpstreamErrorBody(body), config);
	return detail ? `Provider returned HTTP ${status}: ${detail}` : `Provider returned HTTP ${status}`;
}

/**
 * 探测过程抛出异常时的原因。
 *
 * 异常类名单独没有诊断价值（订阅桥的 `ApiError` 可能是「没有可用账号」或
 * 「不支持该模型」），因此带上 message；超时保持简短，避免把带 URL 的
 * 长 message 写进每一条记录。
 * @param error - 捕获到的异常
 * @param config - 含部署凭据与请求头的配置
 */
export function describeProbeException(error: unknown, config: unknown): string {
	if (error instanceof Error && error.name === "TimeoutError") {
		return "Health check timed out";
	}
	const name = error instanceof Error ? error.name : "Error";
	const message = error instanceof Error ? error.message : String(error);
	const detail = message.length > 0 ? describe(message, config) : "";
	return detail ? `Health check failed: ${name}: ${detail}` : `Health check failed: ${name}`;
}
