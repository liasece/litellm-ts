export type LogsSortField = "startTime" | "spend" | "total_tokens" | "request_duration_ms";
export type SessionGroupType = "session_id" | "claude_code_user_id";
export interface SessionGroupRef {
	type: SessionGroupType;
	id: string;
}
export interface LogEntry {
	request_id: string;
	api_key?: string | null;
	key_alias?: string | null;
	team_id?: string | null;
	model?: string | null;
	/** 实际写入上游请求正文的模型名；列表与详情都用它表达 Executed。 */
	upstream_model?: string | null;
	model_id?: string | null;
	api_base?: string | null;
	call_type?: string | null;
	spend?: number | null;
	total_tokens?: number | null;
	prompt_tokens?: number | null;
	completion_tokens?: number | null;
	cache_read_input_tokens?: number | null;
	cache_creation_input_tokens?: number | null;
	/** 本行实收的每 token 单价（已含峰时倍率）；结算时冻结，历史行可能缺省。 */
	unit_prices?: Record<string, number> | null;
	/** 请求开始时命中的峰谷档位；部署未配置峰谷时为 null。 */
	peak_tier?: string | null;
	startTime: string;
	endTime?: string | null;
	user?: string | null;
	end_user?: string | null;
	custom_llm_provider?: string | null;
	metadata?: Record<string, unknown> | null;
	cache_hit?: string | boolean | null;
	cache_key?: string | null;
	request_tags?: unknown;
	requester_ip_address?: string | null;
	messages?: unknown;
	response?: unknown;
	proxy_server_request?: unknown;
	session_id?: string | null;
	session_group_type?: SessionGroupType | null;
	session_group_id?: string | null;
	status?: string | null;
	/** 请求是否要求流式；false 表示非流式，没有「首帧」这个时刻（后端按请求体投影）。 */
	stream?: boolean | null;
	completionStartTime?: string | null;
	request_duration_ms?: number | null;
	session_total_count?: number | null;
	session_total_spend?: number | null;
	mcp_tool_call_count?: number | null;
	mcp_tool_call_spend?: number | null;
	[field: string]: unknown;
}
export interface LogsPage {
	data: LogEntry[];
	total: number;
	page: number;
	page_size: number;
	total_pages: number;
	session_total_count?: number;
	/** 当前过滤条件下仍在处理的请求数；列表把它单独展示在页头。 */
	active_total?: number;
}
export interface SessionLogsPage extends LogsPage {
	snapshot?: string | null;
	next_cursor?: string | null;
}
export interface SessionLogsOptions {
	page?: number;
	pageSize?: number;
	teamId?: string;
	snapshot?: string | null;
	cursor?: string;
	knownTotal?: number;
	includeContent?: boolean;
	signal?: AbortSignal;
}
export type LogsOptionalColumnId = "call_type" | "team_name" | "key_hash" | "user" | "end_user" | "request_tags";
export const LOGS_OPTIONAL_COLUMNS: readonly { id: LogsOptionalColumnId; label: string }[] = [
	{ id: "call_type", label: "Type" },
	{ id: "team_name", label: "Team Name" },
	{ id: "key_hash", label: "Key Hash" },
	{ id: "user", label: "Internal User" },
	{ id: "end_user", label: "End User" },
	{ id: "request_tags", label: "Tags" },
];
