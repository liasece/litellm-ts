import type { MessagePart } from "./PrettyMessagesModels";
export interface SessionTimelineInternalCall {
	id: string;
	request_id: string;
	capability: string;
	stage?: string;
	call_type: string;
	model: string;
	status?: string;
	start_time: string;
	end_time: string;
	duration_ms?: number;
	spend: number;
	total_tokens: number;
	executor?: string;
	credential?: string;
	tool_call_ids?: string[];
	arguments?: Record<string, unknown>;
	thinking?: string;
	thinking_truncated?: boolean;
	output?: string;
	output_truncated?: boolean;
	error?: string;
}
export interface SessionTimelineEvent {
	image_sources?: Record<string, string>;
	id: string;
	/** 事件所属的上下文分支；旧响应可能没有该字段。 */
	branch_id?: string;
	/** 结算时归并出的消息序列分支 ID；历史行与在途行没有该字段。 */
	lineage_branch_id?: string;
	request_id: string;
	role: "system" | "user" | "assistant" | "tool" | "request" | "error";
	label: string;
	timestamp: string;
	model: string;
	content: string;
	parts?: MessagePart[];
	status?: string;
	context_transition?: "source" | "continuation";
	auxiliary?: { kind: "summary" | "suggestion" | "compact"; spend: number; total_tokens: number };
	internal_call?: boolean;
	builtin_capability?: string;
	parent_request_id?: string;
	private_tool_call?: boolean;
	call?: MessagePart;
	internal_calls?: SessionTimelineInternalCall[];
	internal_call_detail?: SessionTimelineInternalCall;
}
export interface SessionActiveTimelineRequest {
	request_id: string;
	events: SessionTimelineEvent[];
}
export interface SessionTimelineSummary {
	keys: { alias: string | null; hash: string }[];
	request_count: number;
	event_count: number;
	total_spend: number;
	total_tokens: number;
	duration_seconds: number;
	start_time: string | null;
	end_time: string | null;
	filtered_request_count?: number;
	in_progress_request_count?: number;
}
export interface SessionTimelineWindow {
	returned_requests: number;
	total_requests: number;
	has_more: boolean;
	before: string | null;
	after?: string | null;
	limit: number | null;
}
/**
 * 同一 session 分组里的一个上下文分支。
 *
 * 一个分组可能同时承载主对话与旁路请求，二者首条 system 提示词不同；Tab 按
 * `message_count` 降序排列，第一个是消息最多的默认分支。
 */
export interface SessionTimelineBranch {
	id: string;
	label: string;
	preview?: string;
	request_count: number;
	message_count: number;
	event_count: number;
	start_time?: string | null;
	end_time?: string | null;
}

export interface SessionTimelineResponse {
	data: SessionTimelineEvent[];
	summary: SessionTimelineSummary;
	active_requests?: SessionActiveTimelineRequest[];
	branches?: SessionTimelineBranch[];
	window?: SessionTimelineWindow;
}
export interface SessionTimelineUpdate {
	upsert: SessionTimelineEvent[];
	order?: string[];
	removed?: string[];
	summary: SessionTimelineSummary;
	active_requests: SessionActiveTimelineRequest[];
	branches?: SessionTimelineBranch[];
}
