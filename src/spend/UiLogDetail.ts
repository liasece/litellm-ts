/**
 * Logs 详情页的数据面。
 *
 * 同一个"详情负载"被两个入口共用：HTTP 的 `/spend/logs/ui/:request_id` 与 WebSocket
 * 订阅 `/spend/logs/ui/stream`。把查询与合并逻辑集中在这里，流式推送的每一帧与一次性
 * 拉取的结果保持同一形状，前端只需按顶层字段合并。
 */

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";
import { readLiveResponseSnapshot } from "./LiveResponseRegistry";
import { createModuleLogger } from "../core/utils/logger";
import { spendReportingRepositoryFor } from "../repositories/SpendReportingRepository";
import { getRequestResponsePayloadFromColdStorage } from "./SpendLogColdStorage";
import { hydrateSpendLogRow, prepareSpendLogProxyForStorage } from "./SpendLogBlocks";
import { toFiniteNumber } from "./spendManagementFormatters";

const logger = createModuleLogger("Spend:UiLogDetail");

/** 详情负载：SpendLogs 行、冷存储 payload 或在途行投影。 */
export type UiLogDetailPayload = Record<string, unknown>;

/**
 * 读取进行中 checkpoint 里已经观测到的 token 用量。
 *
 * 普通流式写归一化的 prompt/completion/total；CLIProxy 的 responses_execution 直接存
 * provider 原始 usage（input/output_tokens），两种命名都要认。
 * @param checkpoint - 在途行里的执行 checkpoint
 */
export function readInProgressUsage(
	checkpoint: Record<string, unknown> | undefined,
): { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined {
	const usage = checkpoint?.["usage"];
	if (typeof usage !== "object" || usage === null) {
		return undefined;
	}
	const record = usage as Record<string, unknown>;
	const promptTokens = toFiniteNumber(record["prompt_tokens"] ?? record["input_tokens"]);
	const completionTokens = toFiniteNumber(record["completion_tokens"] ?? record["output_tokens"]);
	const totalTokens = toFiniteNumber(record["total_tokens"], promptTokens + completionTokens);
	if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
		return undefined;
	}
	return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens };
}

/**
 * 在途行的轻量修订号：日志流据此判断"这次轮询是否有新东西"，避免每次重读整份负载。
 *
 * `updated_at` 由 checkpoint 补写、心跳续租与一次性字段补写共同推进，任何真实变化都会让它前进。
 * @param db - 数据库实例
 * @param requestId - 请求 ID
 */
export async function readActiveRequestRevision(
	db: NodePgDatabase<typeof schema>,
	requestId: string,
): Promise<{ present: boolean; updatedAt: string | null; status: string | null }> {
	const row = await spendReportingRepositoryFor(db).findActiveRequestRevision(requestId);
	if (!row) {
		return { present: false, updatedAt: null, status: null };
	}
	return {
		present: true,
		updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
		status: row.status,
	};
}

/**
 * 进行中请求的详情投影。
 *
 * 返回在途行里已经补写确定的字段（provider/api_base/model_id/上游交换/TTFT/已观测
 * token），使详情页不必等最终 SpendLog 才显示路由与用量。
 * @param db - 数据库实例
 * @param requestId - 请求 ID
 */
export async function buildActiveRequestDetail(db: NodePgDatabase<typeof schema>, requestId: string): Promise<UiLogDetailPayload | null> {
	const activeRow = (await spendReportingRepositoryFor(db).findActiveRequestDetailRow(requestId)) as
		| (Record<string, unknown> & {
				readonly request_id: string;
				readonly call_type: string | null;
				readonly startTime: Date;
				readonly completion_start_time: Date | null;
				readonly request_duration_ms: number | null;
		  })
		| undefined;
	if (activeRow === undefined) {
		return null;
	}
	const metadata = (activeRow.metadata ?? {}) as Record<string, unknown>;
	// 实时快照优先：流式内容只存在于本进程内存，数据库里的同名字段仅作为进程重启后的兜底。
	const liveSnapshot = readLiveResponseSnapshot(requestId) as Record<string, unknown> | null;
	// checkpoint 双 key 兼容——普通流式写 streaming_execution，CLIProxy 写 responses_execution，前者优先。
	const checkpoint =
		liveSnapshot ??
		(metadata["streaming_execution"] as Record<string, unknown> | undefined) ??
		(metadata["responses_execution"] as Record<string, unknown> | undefined);
	// 进行中请求的 proxy_server_request 含传输层补写的 upstream 信息；早期 checkpoint 里
	// 记录的 upstream 字段作为兜底，保证升级前写入的行也能看到上游视图。
	// 在途行正文按内容寻址存块，这里先组装回完整请求体再与 checkpoint 合并。
	const hydratedActive = await hydrateSpendLogRow(db, { proxy_server_request: activeRow.proxy_server_request });
	// checkpoint 来自旧进程时可能仍带认证头，合并前按写路径同样脱敏。
	const upstreamRequest = prepareSpendLogProxyForStorage(checkpoint?.["upstream_request"]) as Record<string, unknown> | undefined;
	const upstreamResponse = prepareSpendLogProxyForStorage(checkpoint?.["upstream_response"]) as Record<string, unknown> | undefined;
	const proxyServerRequest = {
		...((hydratedActive.proxy_server_request as Record<string, unknown> | null | undefined) ?? {}),
		...(upstreamRequest ? { upstream_request: upstreamRequest } : {}),
		...(upstreamResponse ? { upstream_response: upstreamResponse } : {}),
	};
	// checkpoint 是内部执行细节，已经从 response/usage 单独暴露，不再混进 metadata。
	const settledMetadata: Record<string, unknown> = { ...metadata };
	delete settledMetadata["streaming_execution"];
	delete settledMetadata["responses_execution"];
	const usage = readInProgressUsage(checkpoint);
	// TTFT 来自首个 chunk 补写；升级前的行只有 CLIProxy checkpoint 里的 first_chunk_at。
	const checkpointFirstChunk =
		typeof checkpoint?.["first_chunk_at"] === "string" ? new Date(checkpoint["first_chunk_at"] as string) : null;
	const completionStartTime = activeRow.completion_start_time ?? checkpointFirstChunk;
	// 并发排队是进行中行的子状态；页面按顶层 status 判断是否仍在加载并展示标签，
	// 这里把 metadata 的 queued 提升出来，列表与详情显示同一状态。
	const status = metadata["status"] === "queued" ? "queued" : "in_progress";
	return {
		messages: undefined,
		response: (checkpoint?.["response"] as Record<string, unknown> | undefined) ?? null,
		proxy_server_request: proxyServerRequest,
		status: status,
		request_id: activeRow.request_id,
		call_type: activeRow.call_type,
		startTime: activeRow.startTime.toISOString(),
		endTime: new Date().toISOString(),
		completionStartTime:
			completionStartTime instanceof Date && !Number.isNaN(completionStartTime.getTime()) ? completionStartTime.toISOString() : null,
		model: activeRow.model,
		model_id: activeRow.model_id,
		model_group: activeRow.model_group,
		custom_llm_provider: activeRow.custom_llm_provider,
		api_base: activeRow.api_base,
		user: activeRow.user,
		team_id: activeRow.team_id,
		organization_id: activeRow.organization_id,
		end_user: activeRow.end_user,
		requester_ip_address: activeRow.requester_ip_address,
		session_id: activeRow.session_id,
		request_tags: activeRow.request_tags,
		request_duration_ms: activeRow.request_duration_ms,
		prompt_tokens: usage?.prompt_tokens ?? 0,
		completion_tokens: usage?.completion_tokens ?? 0,
		total_tokens: usage?.total_tokens ?? 0,
		usage: checkpoint?.["usage"] ?? null,
		metadata: settledMetadata,
	};
}

/**
 * 把内存里的最新快照合并进详情负载。
 *
 * 日志流订阅期间不再回读数据库：静态字段沿用订阅时读到的那份，只有随流变化的字段
 * （响应正文、usage、上游交换、时长与结束时间）按快照替换。纯 CPU 操作，调用方可以
 * 在每次推送时执行。
 * @param payload - 订阅时读取的详情负载
 * @param checkpoint - 内存快照（缺失时原样返回）
 * @param now - 当前时间，用于重算时长
 */
export function applyLiveCheckpointToDetail(
	payload: UiLogDetailPayload,
	checkpoint: Record<string, unknown> | null | undefined,
	now: Date = new Date(),
): UiLogDetailPayload {
	if (checkpoint === null || checkpoint === undefined) {
		return payload;
	}
	const usage = readInProgressUsage(checkpoint);
	const previousProxy = (payload["proxy_server_request"] as Record<string, unknown> | null | undefined) ?? {};
	const upstreamRequest = prepareSpendLogProxyForStorage(checkpoint["upstream_request"]) as Record<string, unknown> | undefined;
	const upstreamResponse = prepareSpendLogProxyForStorage(checkpoint["upstream_response"]) as Record<string, unknown> | undefined;
	const startTime = typeof payload["startTime"] === "string" ? Date.parse(payload["startTime"]) : Number.NaN;
	const checkpointFirstChunk = typeof checkpoint["first_chunk_at"] === "string" ? checkpoint["first_chunk_at"] : undefined;
	return {
		...payload,
		response: (checkpoint["response"] as Record<string, unknown> | undefined) ?? null,
		usage: checkpoint["usage"] ?? null,
		prompt_tokens: usage?.prompt_tokens ?? 0,
		completion_tokens: usage?.completion_tokens ?? 0,
		total_tokens: usage?.total_tokens ?? 0,
		proxy_server_request: {
			...previousProxy,
			...(upstreamRequest ? { upstream_request: upstreamRequest } : {}),
			...(upstreamResponse ? { upstream_response: upstreamResponse } : {}),
		},
		completionStartTime: payload["completionStartTime"] ?? checkpointFirstChunk ?? null,
		endTime: now.toISOString(),
		request_duration_ms: Number.isNaN(startTime) ? payload["request_duration_ms"] : Math.max(0, now.getTime() - startTime),
	};
}

/**
 * `/spend/logs/ui/:request_id` 与日志流最终帧共用的详情负载。
 *
 * 对齐 PY ui_view_request_response_for_request_id（spend_management_endpoints.py:2028-2048）：
 * 先遍历冷存储 CustomLogger（S3/GCS 等），任一返回非 null payload 即采用；
 * 无注册实现或全部未命中时回落 DB 重列，最后才看是否仍在执行。
 * @param db - 数据库实例
 * @param requestId - 请求 ID
 * @param startDate - 可选起始时间（收窄冷存储回查窗口）
 * @param endDate - 可选结束时间
 * @param options - `compactAliases`：保留与列根相同的 `"$messages"` 标记，避免详情重复展开
 */
export async function buildUiSpendLogDetail(
	db: NodePgDatabase<typeof schema>,
	requestId: string,
	startDate?: Date,
	endDate?: Date,
	options: { readonly compactAliases?: boolean } = {},
): Promise<UiLogDetailPayload | null> {
	const coldStoragePayload = await getRequestResponsePayloadFromColdStorage(requestId, startDate, endDate, (_coldStorageLogger, error) =>
		logger.warn(`/spend/logs/ui/:request_id 冷存储回查失败: ${(error as Error).message}`),
	);
	if (coldStoragePayload !== null) {
		// 冷存储里的负载与落库同源，可能也是引用形态；同样按块组装。
		return await hydrateSpendLogRow(db, coldStoragePayload, options);
	}

	const completed = await spendReportingRepositoryFor(db).findSpendLogDetailColumns(requestId);
	if (completed) {
		// 内容寻址去重后，messages / proxy_server_request 里存的是块引用；
		// 详情与日志流共用这一处组装，保证两种编码对外形状一致。
		return await hydrateSpendLogRow(db, completed, options);
	}

	return await buildActiveRequestDetail(db, requestId);
}
