/**
 * 记账请求 ID 的生成与判重依据。
 *
 * 单独拆出来的理由：这个 ID 同时被在途登记、预留账本、结算写入与响应头使用，是它们唯一的
 * 共同输入。把它放在叶子模块后，上述模块只依赖「ID 从哪来」，不会为了拿 ID 而互相牵连，
 * 变更幂等键命名空间规则时也只改一处。
 */

import { createHash, randomUUID } from "node:crypto";
import type { Request } from "express";

/**
 * 获取请求级稳定账务 ID；客户端幂等键始终按认证 key 命名空间隔离。
 * @param req
 */
/**
 * 请求是否由客户端指定了 request_id。
 *
 * 客户端指定的 id 需要幂等判重（重复提交必须拒绝）；服务端自生成的 UUID 不可能重复，
 * 调用方据此决定在途登记要不要挡在首个上游请求之前。
 * @param req - 当前 Express 请求
 */
export function hasClientSuppliedRequestId(req: Request): boolean {
	const headerValue = req.headers["x-request-id"] ?? req.headers["idempotency-key"];
	const stableHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	return typeof stableHeader === "string" && stableHeader.length > 0;
}

/**
 * 取得（必要时生成）本次请求的记账 ID。
 * @param req - 当前 Express 请求
 * @returns 与 SpendLog、在途登记共用的 request_id
 */
export function getOrCreateSpendRequestId(req: Request): string {
	if (req.spendRequestId) {
		return req.spendRequestId;
	}
	const headerValue = req.headers["x-request-id"] ?? req.headers["idempotency-key"];
	const stableHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	if (typeof stableHeader === "string" && stableHeader.length > 0) {
		const authNamespace = req.auth?.token ?? req.auth?.api_key ?? "anonymous";
		req.spendRequestId = createHash("sha256").update(authNamespace).update("\0").update(stableHeader).digest("hex");
	} else {
		req.spendRequestId = randomUUID();
	}
	return req.spendRequestId;
}
