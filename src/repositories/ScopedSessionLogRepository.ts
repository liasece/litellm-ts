import { sql } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import { liteLLM_ActiveRequests } from "../db/schema/activeRequests";
import { liteLLM_SpendLogs } from "../db/schema/spendLogs";
import type { SessionPosition } from "../spend/sessionPosition";

/** 单一鉴权密钥的会话读取范围。 */
export interface SessionLogQuery {
	/** 本次认证的密钥哈希。 */
	readonly key: string;
	/** 规范会话分组键。 */
	readonly group: string;
	/** 执行开始时刻。 */
	readonly start: Date;
	/** 本次读取的截止时刻。 */
	readonly end: Date;
	/** 最近已结算的请求位置。 */
	readonly after: SessionPosition | null;
	/** 向前翻页的上界。 */
	readonly before: SessionPosition | null;
	/** 单次最多返回的请求数。 */
	readonly limit: number;
}

/** 只读客户端正文与定位信息，用于还原按块存储的请求。 */
export interface SessionLogRow extends Record<string, unknown> {
	/** 网关请求标识。 */
	request_id: string;
	/** 网关收到请求的时刻。 */
	start_time: Date;
	/** 在途请求尚无完成时间。 */
	end_time: Date | null;
	/** 本次记录的模型。 */
	model: string;
	/** 在途或结算状态。 */
	status: string;
	/** 会话分支 ID；在途行与历史行为 null。 */
	branch_id: string | null;
	/** 引用别名的还原依据。 */
	messages: unknown;
	/** 只保留客户端正文。 */
	proxy_server_request: {
		/** 客户端请求快照。 */
		body: unknown;
	};
	/** 客户端响应或在途检查点。 */
	response: unknown;
}

/**
 * 在途行和结算行在同一条语句的快照内交接。两个分支都必须先按调用密钥过滤，
 * 即使角色是管理员也不扩大范围。只提取入口 body，整份代理记录含上游身份与交换细节。
 * @param db - 日志库。
 * @param query - 由认证上下文确定的密钥与请求窗口。
 */
export async function listOwnSessionLogs(db: DrizzleDb, query: SessionLogQuery): Promise<SessionLogRow[]> {
	const position = query.after ?? query.before;
	const direction = query.after ? sql`ASC` : sql`DESC`;
	const comparison = query.after ? sql`>` : sql`<`;
	const cursor = position
		? sql`AND ("startTime", request_id) ${comparison} (${position.startTime.toISOString()}::timestamp, ${position.requestId})`
		: sql``;
	const scope = sql`api_key = ${query.key}
		AND "startTime" BETWEEN ${query.start.toISOString()}::timestamp AND ${query.end.toISOString()}::timestamp
		${cursor}`;
	const order = sql`ORDER BY "startTime" ${direction}, request_id ${direction} LIMIT ${query.limit + 1}`;
	const result = await db.execute<SessionLogRow>(sql`
		SELECT request_id, "startTime" AT TIME ZONE 'UTC' AS start_time, "endTime" AT TIME ZONE 'UTC' AS end_time, model, status, branch_id, messages,
			jsonb_build_object('body', proxy_server_request->'body') AS proxy_server_request, response
		FROM (
			(SELECT request_id, "startTime", "endTime", model, status, branch_id, messages, proxy_server_request, response
			 FROM ${liteLLM_SpendLogs} WHERE ${scope} AND session_group_key = ${query.group} ${order})
			UNION ALL
			(SELECT request_id, "startTime", NULL, model, status, NULL, NULL, proxy_server_request,
				coalesce(metadata->'streaming_execution'->'response', metadata->'responses_execution'->'response')
			 FROM ${liteLLM_ActiveRequests} WHERE ${scope} AND metadata->>'session_group_key' = ${query.group}
				AND status = 'in_progress' AND expires_at > now() AT TIME ZONE 'UTC' ${order})
		) AS session_rows ${order}`);
	return result.rows;
}
