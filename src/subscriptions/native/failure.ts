/**
 * 订阅上游失败的语义分类。
 *
 * 状态码只描述上游如何拒绝请求，不总是失败原因。以前桥接层把所有 403 都当凭据失败，
 * 又单独用正文正则豁免地区限制，结果 CommandCode 的 permission_error（免费模型窗口
 * 结束）被当成凭据错误：刷新静态 key、冷却整个账号、还依次换账号重打，最后多个账号
 * 都留下相同的错误。这里把「上游说了什么」收敛成一个类别，由适配器按自己的错误
 * 结构分类，再以 HTTP 语义兜底；调度和界面只消费这个类别。
 */

import type { SubscriptionFailureKind } from "../../shared/SubscriptionFailure";
import type { SubscriptionProviderAdapter } from "./types";

/**
 * 上游用普通 4xx 表达「这个账号的额度用完了」时的错误体特征。
 *
 * 状态码本身分不清「请求写错了」和「这个账号没钱了」：CommandCode 对余额不足返回
 * 400 invalid_request_error（"You have insufficient credits…"），有的 Provider 用 402。
 * 这种失败换账号通常就能恢复，但按 400 处理会把整个订阅判成失败、直接掉到跨 Provider
 * fallback，等于跳过了同 Provider 的其他账号。
 */
const CREDIT_EXHAUSTION_PATTERNS: readonly RegExp[] = [
	/insufficient (?:credit|credits|funds|balance)/i,
	/insufficient[_\s-]*quota/i,
	/(?:credit|balance)[^.]{0,24}(?:too low|exhausted|depleted|is zero|zero balance)/i,
	/no (?:remaining )?(?:credits|balance)/i,
	/out of credits/i,
	/(?:exceeded|reached|hit)[^.]{0,24}(?:quota|credit limit)/i,
	/quota[\s_-]*(?:exceeded|exhausted)/i,
	/payment required/i,
	// 套餐窗口类额度：CommandCode 周额度用尽返回 429 "You've reached your weekly
	// usage limit for your plan"，与「这一刻被限流」不同，恢复单位是天/周。
	/usage limit/i,
	/(?:exceeded|reached|hit)[^.]{0,32}(?:weekly|monthly|daily|plan)[^.]{0,16}limit/i,
	/(?:quota|limit)[^.]{0,24}resets? at/i,
];

/** 额度耗尽响应里的重置时间；匹配 "resets at 2026-11-24T08:31:52.397Z" 这类文案。 */
const CREDIT_RESET_PATTERN = /resets?(?:\s+at|\s+on)?[^0-9]{0,8}(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

/**
 * 判断一次失败是否属于账号额度耗尽。
 *
 * 400 是「余额不足」这类请求体语义，429 也可能是套餐窗口用尽（CommandCode 周额度
 * 就是 429 + "weekly usage limit"）。普通限流文案不含额度关键词，仍按限流处理；
 * 只有命中额度特征时才按账号级耗尽。403 也可能是额度拒绝（例如 Google 的
 * QUOTA_EXHAUSTED），所以同样检查正文而不是按状态码一刀切。
 * @param status - 上游状态码
 * @param body - 已解析的错误体；可能是对象也可能是纯文本
 */
export function isCreditExhaustion(status: number, body: unknown): boolean {
	if (status !== 400 && status !== 402 && status !== 403 && status !== 429) {
		return false;
	}
	let text: string;
	if (typeof body === "string") {
		text = body;
	} else if (body === undefined || body === null) {
		return false;
	} else {
		try {
			text = JSON.stringify(body);
		} catch {
			return false;
		}
	}
	if (text.length === 0) {
		return false;
	}
	return CREDIT_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 从额度耗尽文案里取出重置时间。
 *
 * 上游会把套餐窗口的恢复时间直接写在错误文案里（"Your limit resets at
 * 2026-11-24T08:31:52.397Z"），比额度接口更早、也更贴近这次失败；拿得到就按它冷却，
 * 拿不到才退回额度接口快照与默认时长。
 * @param body - 已解析的错误体
 * @returns 重置时间戳；没有可解析时间时 undefined
 */
export function creditExhaustionResetAt(body: unknown): number | undefined {
	if (body === undefined || body === null) {
		return undefined;
	}
	let text: string;
	if (typeof body === "string") {
		text = body;
	} else {
		try {
			text = JSON.stringify(body);
		} catch {
			return undefined;
		}
	}
	const matched = CREDIT_RESET_PATTERN.exec(text);
	if (!matched) {
		return undefined;
	}
	const parsed = Date.parse(matched[1] ?? "");
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * 判定一次失败的语义类别。
 *
 * 顺序上先看额度文案：同样的 status 下，它比状态码本身更精确（CommandCode 的 400
 * 余额不足仍要按账号级额度耗尽处理）。随后询问适配器是否认识自己上游的错误结构，
 * 最后由 HTTP 语义兜底：401 才是凭据，403 是已认证但无权限，429 是限流。
 * @param adapter - 发起请求的适配器；可选的 classifyFailure 提供上游专属识别
 * @param status - 上游状态码
 * @param body - 已解析的错误体
 */
export function classifyUpstreamFailure(
	adapter: Pick<SubscriptionProviderAdapter, "classifyFailure"> | undefined,
	status: number,
	body: unknown,
): SubscriptionFailureKind {
	if (isCreditExhaustion(status, body)) {
		return "quota";
	}
	const providerKind = adapter?.classifyFailure?.(status, body);
	if (providerKind !== undefined) {
		return providerKind;
	}
	if (status === 401) {
		return "credential";
	}
	if (status === 402) {
		return "quota";
	}
	if (status === 403) {
		return "permission";
	}
	if (status === 429) {
		return "rate_limit";
	}
	if (status === 408 || status >= 500) {
		return "upstream";
	}
	return "request";
}
