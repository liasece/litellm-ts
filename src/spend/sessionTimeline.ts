import { createHash } from "node:crypto";
import { describeSessionMessages } from "./sessionContinuity";
import { CLIENT_RESUME_TEXT } from "./anthropicSnapshot";
import { describeAnthropicContinuity } from "./anthropicContinuity";
import { geminiSessionMessages } from "./sessionProtocol";
import { SessionTimelineOrder } from "./sessionTimelineOrder";
import { SPEND_LOG_REF_MISSING_KEY, isMissingSpendLogBlockRef } from "./SpendLogBlocks";
import { CONTENT_FIELD_RULES, readFieldRule, reasoningTextFromBlock } from "../core/utils/contentFields";

/**
 * 从内容块按规则表取字段；规则集中在 {@link CONTENT_FIELD_RULES}。
 * @param record - 内容块或消息对象
 * @param rule - 该语义的提取规则
 */
function pickField(record: unknown, rule: { readonly candidates: readonly string[]; readonly fallback?: unknown }): unknown {
	return readFieldRule(record, rule);
}

/** Conversation roles plus synthetic request and error events used by the timeline. */
export type SessionTimelineRole = "system" | "user" | "assistant" | "tool" | "request" | "error";

/** Provider-independent rendering categories for message content blocks. */
export type SessionTimelinePartKind =
	| "text"
	| "thinking"
	| "redacted_thinking"
	| "tool_call"
	| "tool_result"
	| "web_search"
	| "file_search"
	| "computer"
	| "code"
	| "code_result"
	| "image"
	| "document"
	| "audio"
	| "refusal"
	| "unknown";

/** A renderable content block retaining tool identity and provider-specific details. */
export interface SessionTimelinePart {
	/** Rendering category after normalization from the provider's content type. */
	readonly kind: SessionTimelinePartKind;
	/** Display label for the normalized content block. */
	readonly label: string;
	/** Original provider content type, when supplied. */
	readonly sourceType?: string;
	/** Protocol item or tool-call identifier used to correlate related blocks. */
	readonly id?: string;
	/** Tool or operation name when the block identifies one. */
	readonly name?: string;
	/** Human-readable content extracted from the block. */
	readonly text?: string;
	/** Structured arguments, results or other details retained for inspection. */
	readonly data?: unknown;
	/** Provider status associated with this content block. */
	readonly status?: string;
	/** Whether the provider marked this block as a tool error. */
	readonly isError?: boolean;
	/** Nested content blocks, such as the structured content of a tool result. */
	readonly parts?: SessionTimelinePart[];
}

interface ParsedMessage {
	/** Responses 丢弃不可展示项后仍按原始下标查增量标记。 */
	readonly inputIndex?: number;
	readonly role: "system" | "user" | "assistant" | "tool";
	readonly content: string;
	readonly toolCalls?: ToolCall[];
	readonly toolCallId?: string;
	readonly parts?: SessionTimelinePart[];
}

interface ToolCall {
	readonly id: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
}

const AUDIT_LABELS = { summary: "上下文摘要", suggestion: "输入建议", compact: "上下文压缩" } as const;
type SessionAuditKind = keyof typeof AUDIT_LABELS;

/** Spend-log projection and optional classification metadata consumed by the timeline reducer. */
export interface SessionTimelineSourceRow {
	/** 摘要和建议只留下审计事件，不参与主对话去重和排序。 */
	readonly session_kind?: string | null;
	/** Spend-log request identity used to link timeline events to their request. */
	readonly request_id: string;
	/** Recorded API call type, also used when no conversation body is available. */
	readonly call_type: string;
	/** Key identifier stored with the spend log, used to group the session's keys. */
	readonly api_key?: string | null;
	/** Display alias for the recorded key, when available. */
	readonly key_alias?: string | null;
	/** Recorded request cost added to the visible session total. */
	readonly spend: number;
	/** Recorded request token usage added to the visible session total. */
	readonly total_tokens: number;
	/** Request start time used for input events and the session's earliest boundary. */
	readonly startTime: Date | string;
	/** Request end time used for response events and the session's latest boundary. */
	readonly endTime: Date | string;
	/** Recorded model name shown on each event from this request. */
	readonly model: string;
	/** Spend-log status, taking precedence over the metadata status when present. */
	readonly status: string | null;
	/** Status retained in metadata for records without a top-level status. */
	readonly metadata_status: string | null;
	/** Recorded failure details used when no response message is available. */
	readonly error_information: unknown;
	/** Request body or compacted history containing the messages to reconstruct. */
	readonly request_payload: unknown;
	/** Recorded provider response from which output events are reconstructed. */
	readonly response_payload: unknown;
	/** Recognized client identity used to classify auxiliary requests. */
	readonly request_client?: string | null;
	/** Number of system blocks used to classify known auxiliary request shapes. */
	readonly request_system_count?: number | null;
	/** Original request message count, before history compaction. */
	readonly request_message_count?: number | null;
	/** Number of declared tools used to distinguish auxiliary request families. */
	readonly request_tool_count?: number | null;
	/** First declared tool name used to identify auxiliary web-search requests. */
	readonly request_first_tool_name?: string | null;
	/** Prefix of the first system prompt used for auxiliary request classification. */
	readonly request_first_system_prompt?: string | null;
	/** Stable identity of the first system block, available before payload compaction. */
	readonly request_branch_system_key?: string | null;
	/**
	 * 结算时归并出的会话分支 ID（`LiteLLM_SpendLogs.branch_id`，Git 式消息序列血缘）。
	 *
	 * 与 `request_branch_system_key` 推导出的展示分支是两套口径：后者只按首条 system
	 * 提示词区分上下文，前者按完整消息序列的最长公共前缀区分同一上下文内的分叉。
	 * 历史行与在途行没有该值。
	 */
	readonly branch_id?: string | null;
	/** Prefix of the first system prompt used as a branch tab label. */
	readonly request_branch_system_prompt?: string | null;
	/** Prefix of the second system prompt used for auxiliary request classification. */
	readonly request_second_system_prompt?: string | null;
	/** First message role projected for auxiliary classification and opening-system selection. */
	readonly request_first_message_role?: string | null;
	/** Second message role projected for auxiliary classification without loading full history. */
	readonly request_second_message_role?: string | null;
	/** First message text prefix used to identify security-monitor context. */
	readonly request_first_message_text?: string | null;
	/** Second message text prefix used to identify security-monitor transcripts. */
	readonly request_second_message_text?: string | null;
	/**
	 * Occurrence numbers in the original cumulative request snapshot, aligned
	 * with request_payload after the endpoint has reduced it to unseen messages.
	 */
	readonly request_message_occurrences?: readonly number[];
	/**
	 * Flags aligned with the compact request payload. A true entry came from a
	 * position beyond the previous cumulative high-water mark, so user/tool
	 * content remains a new occurrence even when it intentionally repeats.
	 */
	readonly request_message_delta_flags?: readonly boolean[];
	/** Whether request content is already available, including history intentionally compacted away. */
	readonly request_payload_available?: boolean;
	/**
	 * 请求内容取自最终上游请求（模型实际收到的消息），而不是客户端请求快照。
	 *
	 * 内部处理（能力注入、协议转换、私有工具循环）会改变请求消息；读取侧优先使用
	 * 传输层记录的最终上游请求，使时间线展示模型真正看到的输入。
	 */
	readonly request_payload_upstream?: boolean;
	/** Whether response content is available without a cold-storage lookup. */
	readonly response_payload_available?: boolean;
	/** Internal request category; builtin_capability marks proxy-generated capability calls. */
	readonly internal_call_type?: string | null;
	/** Capability name attached to an internal request, such as vision. */
	readonly builtin_capability?: string | null;
	/** Request identity linking an internal capability call to its parent. */
	readonly parent_request_id?: string | null;
	/** Worker request or main-model continuation for a built-in capability call. */
	readonly builtin_capability_stage?: string | null;
	/** Stable executor label recorded for a built-in capability call. */
	readonly builtin_capability_executor?: string | null;
	/** Named credential used by a direct capability executor, never the secret itself. */
	readonly builtin_capability_credential?: string | null;
	/** Private tool-call identity (comma-joined for continuations) that triggered the call. */
	readonly tool_call_id?: string | null;
	/** Display-safe tool arguments captured by the capability auditor. */
	readonly builtin_capability_arguments?: unknown;
}

/** One visible timeline event reconstructed from a logged request or response. */
export interface SessionTimelineItem {
	/** Stable event identifier derived from its request and position within that request. */
	readonly id: string;
	/**
	 * 该事件所属的会话分支。
	 *
	 * 同一个 `session_group_key` 下可能同时存在多个上下文根（例如主会话与“下一条用户
	 * 消息建议”旁路请求）。分支由首条 system 提示词区分，事件只在自己的分支内排序；
	 * 不带该字段的旧响应按单分支处理。
	 */
	readonly branch_id?: string;
	/**
	 * 结算时归并出的会话分支 ID，与本项的展示分支 `branch_id` 无关。
	 *
	 * 展示分支只能区分「不同 system 提示词」的上下文；同一上下文里客户端改写历史产生的
	 * 分叉，两条请求的 system 完全相同，只有消息序列的前缀能区分。历史行与在途行不带该字段。
	 */
	readonly lineage_branch_id?: string;
	/** Spend-log request identity used to open the underlying request details. */
	readonly request_id: string;
	/** Conversation role or synthetic event category used for rendering. */
	readonly role: SessionTimelineRole;
	/** Display label for the event's role. */
	readonly label: string;
	/** Serialized request start or end time associated with this event. */
	readonly timestamp: string;
	/** Recorded model name for the request that produced this event. */
	readonly model: string;
	/** Plain-text representation for display when structured parts are unavailable. */
	readonly content: string;
	/** Structured content blocks preserving tool calls, results and multimodal details. */
	parts?: SessionTimelinePart[];
	/** Local Markdown image destinations resolved from visible generation logs. */
	readonly image_sources?: Readonly<Record<string, string>>;
	/** Block-level or request-level status associated with this event. */
	readonly status?: string;
	/** 辅助事件保留可审计的请求标识和用量，不在时间线重复展开已保存的完整输入。 */
	readonly auxiliary?: { readonly kind: SessionAuditKind; readonly spend: number; readonly total_tokens: number };
	/** 普通对话同时产生压缩结果或使用已验证的压缩上下文，不向界面传递不透明内容。 */
	readonly context_transition?: "source" | "continuation";
	/** True for proxy-generated built-in capability calls; otherwise omitted. */
	readonly internal_call?: boolean;
	/** Built-in capability that produced this internal event, when applicable. */
	readonly builtin_capability?: string;
	/** Parent request identity for a proxy-generated capability call. */
	readonly parent_request_id?: string;
	/**
	 * True for a private tool call the model issued against a built-in
	 * capability. Only SpendLog retains these calls; neither the public
	 * response nor downstream requests contain them.
	 */
	readonly private_tool_call?: boolean;
	/** Matched tool call block, so a result can render its own arguments. */
	readonly call?: SessionTimelinePart;
	/** Built-in capability calls whose private tool result is this event. */
	readonly internal_calls?: readonly SessionTimelineInternalCall[];
	/** Detail for a standalone internal-capability event without a matching tool result. */
	readonly internal_call_detail?: SessionTimelineInternalCall;
}

/**
 * 单次内置能力内部调用的可展开明细。
 *
 * 内部调用不是会话的一轮对话：它属于触发它的私有工具结果，时间线把同一
 * `parent_request_id + tool_call_id` 的审计行聚合到工具结果下；没有匹配工具结果的
 * 调用（例如 vision 的 handler 调用、窗口外的父请求）仍作为独立事件保留，并复用这份明细。
 */
export interface SessionTimelineInternalCall {
	/** Stable audit identity, also used as the standalone event id. */
	readonly id: string;
	/** Spend-log request identity of the internal call itself. */
	readonly request_id: string;
	/** Built-in capability that produced the call. */
	readonly capability: string;
	/** Worker request or main-model continuation. */
	readonly stage?: string;
	/** Recorded protocol call type, such as asearch or amessages. */
	readonly call_type: string;
	/** Model that handled the internal call. */
	readonly model: string;
	/** Recorded status when available. */
	readonly status?: string;
	/** Attempt start time in ISO form. */
	readonly start_time: string;
	/** Attempt end time in ISO form. */
	readonly end_time: string;
	/** Elapsed attempt time when both timestamps are valid. */
	readonly duration_ms?: number;
	/** Cost attributed to this internal call. */
	readonly spend: number;
	/** Token usage attributed to this internal call. */
	readonly total_tokens: number;
	/** Stable executor label, for example model:gpt-4.1. */
	readonly executor?: string;
	/** Named credential used by a direct executor, never the secret itself. */
	readonly credential?: string;
	/** Private tool-call identities that triggered this call. */
	readonly tool_call_ids?: readonly string[];
	/** Display-safe arguments the capability received. */
	readonly arguments?: Readonly<Record<string, unknown>>;
	/** Reasoning emitted by this internal model call, capped for transport. */
	readonly thinking?: string;
	/** True when thinking was cut at the transport cap. */
	readonly thinking_truncated?: boolean;
	/** Text returned by the internal call, capped for transport. */
	readonly output?: string;
	/** True when output was cut at the transport cap. */
	readonly output_truncated?: boolean;
	/** Failure summary for a failed internal call. */
	readonly error?: string;
}

/**
 * Window metadata for a long session.
 *
 * Cumulative chat snapshots grow linearly with the number of turns, so a session with
 * thousands of requests cannot be rendered or transferred in one response. The endpoint
 * returns the newest slice and reports how to page further back.
 */
export interface SessionTimelineWindow {
	/** Number of settled requests returned in this response. */
	readonly returned_requests: number;
	/** Total settled requests in the session, including the ones left for older pages. */
	readonly total_requests: number;
	/** Whether settled requests exist beyond this window in the read direction. */
	readonly has_more: boolean;
	/** Cursor for the next older page; null when the window already reaches the session start. */
	readonly before: string | null;
	/** Cursor for the next newer page; null when the window is empty. */
	readonly after: string | null;
	/** Server-side window size; null when the whole session was returned. */
	readonly limit: number | null;
}

/**
 * 同一会话分组里的一个上下文分支。
 *
 * 一个 `session_group_key` 可能被多个逻辑上下文复用：主对话、旁路建议请求、不同 agent
 * 的独立上下文都会写入同一组。分支以首条 system 提示词为身份，统计和排序只在自己的
 * 请求集合内进行，避免把无关上下文的消息按全局时间穿插。
 */
export interface SessionTimelineBranch {
	/** Stable branch identity derived from the first system prompt. */
	readonly id: string;
	/** Short label for the branch tab. */
	readonly label: string;
	/** Longer system-prompt preview used as the tab title when available. */
	readonly preview?: string;
	/** Number of requests included in this branch. */
	readonly request_count: number;
	/** Largest recorded request message count in this branch, before compaction. */
	readonly message_count: number;
	/** Number of rendered events in this branch. */
	readonly event_count: number;
	/** Earliest event time in this branch, or null when it has no timestamps. */
	readonly start_time?: string | null;
	/** Latest event time in this branch, or null when it has no timestamps. */
	readonly end_time?: string | null;
}

/** Reconstructed events and aggregates for the included requests in a session. */
export interface SessionTimelineResponse {
	/** Events ordered by request history, falling back to time for unrelated events. */
	readonly data: SessionTimelineItem[];
	/** Aggregates over included requests, plus the count of filtered auxiliary requests. */
	readonly summary: {
		/** Distinct keys observed among included requests. */
		readonly keys: ReadonlyArray<{
			/** First available display alias for this key, or null. */
			readonly alias: string | null;
			/** Stored key identifier; empty when only a key alias was available. */
			readonly hash: string;
		}>;
		/** Number of requests included after auxiliary filtering. */
		readonly request_count: number;
		/** Number of rendered events; one request may contribute several events. */
		readonly event_count: number;
		/** Sum of finite recorded costs for included requests. */
		readonly total_spend: number;
		/** Sum of finite recorded token counts for included requests. */
		readonly total_tokens: number;
		/** Span from earliest included start to latest included end, in seconds. */
		readonly duration_seconds: number;
		/** Earliest valid included request start time, or null. */
		readonly start_time: string | null;
		/** Latest valid included request end time, or null. */
		readonly end_time: string | null;
		/** Number of auxiliary requests omitted from both events and aggregates. */
		readonly filtered_request_count: number;
		/** Number of still-running requests overlaid on the settled events. */
		readonly in_progress_request_count: number;
	};
	/**
	 * Branches found in the included requests, longest first.
	 *
	 * The first entry is the default branch. Top-level `data` contains events from all
	 * branches in this order; each event carries `branch_id` so the client can filter
	 * without losing shared pagination or live-update handling.
	 */
	readonly branches?: readonly SessionTimelineBranch[];
	/** Window bounds when only part of a long session was returned. */
	readonly window?: SessionTimelineWindow;
}

/** Controls whether recognized client-side auxiliary requests appear in the timeline. */
export interface SessionTimelineBuilderOptions {
	/**
	 * Debug/audit escape hatch. The default timeline removes only high-confidence
	 * Claude Code service calls; callers can explicitly request the raw sequence.
	 */
	readonly includeAuxiliary?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function safeJsonStringify(value: unknown, pretty = false): string {
	try {
		const serialized = JSON.stringify(value, null, pretty ? 2 : undefined);
		return serialized === undefined ? String(value) : serialized;
	} catch {
		return "[Unserializable content]";
	}
}

/**
 * 客户端辅助任务即使带有完整历史，也不能视为新的用户输入。
 * @param row - 在途或已结算请求的分类结果
 */
function sessionAuditKind(row: Partial<Pick<SessionTimelineSourceRow, "session_kind" | "response_payload">>): SessionAuditKind | undefined {
	if (row.session_kind === "summary" || row.session_kind === "suggestion" || row.session_kind === "compact") {
		return row.session_kind;
	}
	// 旧流水没有独立分类，明确的压缩响应对象同样不能当作新的助手回答。
	return row.session_kind !== "source" && asRecord(row.response_payload)?.object === "response.compaction" ? "compact" : undefined;
}

/**
 * 共享清单、冷存储读取与展示的审计判断。
 * @param row - 轻量清单或已还原的流水
 */
export function isSessionAuditRequest(row: Partial<Pick<SessionTimelineSourceRow, "session_kind" | "response_payload">>): boolean {
	return sessionAuditKind(row) !== undefined;
}

function internalTimelineFields(
	row: SessionTimelineSourceRow,
): Pick<SessionTimelineItem, "internal_call" | "builtin_capability" | "parent_request_id"> {
	const internalCall = row.internal_call_type === "builtin_capability";
	return {
		internal_call: internalCall || undefined,
		builtin_capability: internalCall ? (row.builtin_capability ?? undefined) : undefined,
		parent_request_id: internalCall ? (row.parent_request_id ?? undefined) : undefined,
	};
}

/** 内部调用输出在协议中的上限；审计响应可能包含整篇网页或长文，只保留可读片段。 */
const SESSION_TIMELINE_INTERNAL_OUTPUT_LIMIT = 12_000;

/**
 * 从字符串或内容块数组里取纯文本。
 * @param value - 字符串、内容块数组或其它响应片段
 * @returns 拼接后的文本；无法识别时为空串
 */
function textFromContent(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (!Array.isArray(value)) {
		return "";
	}
	return value
		.map((item) => {
			if (typeof item === "string") {
				return item;
			}
			const record = asRecord(item);
			return typeof record?.text === "string" ? record.text : "";
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * 从 Anthropic 风格的 content 块里取 thinking 文本。
 * @param value - 响应 content 或其中一段块数组
 * @returns 按块顺序拼接的思考文本；没有 thinking 块时为空串
 */
function thinkingFromContent(value: unknown): string {
	if (!Array.isArray(value)) {
		return "";
	}
	return value
		.map((item) => {
			const record = asRecord(item);
			if (!record) {
				return "";
			}
			if (typeof record.thinking === "string" && record.thinking.trim()) {
				return record.thinking;
			}
			if (record.type === "reasoning_text" && typeof record.text === "string") {
				return record.text;
			}
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * 从 Responses 风格的 output 数组里取 reasoning 摘要。
 *
 * `summary` 是模型主动暴露给用户的简短推理；为空时才回退到完整 reasoning 正文，
 * 避免时间线把加密或超长的内部推理整个铺开。
 * @param value - Responses 响应的 output 数组
 * @returns 拼接后的 reasoning 文本
 */
function reasoningFromOutput(value: unknown): string {
	if (!Array.isArray(value)) {
		return "";
	}
	return value
		.map((item) => {
			const output = asRecord(item);
			if (output?.type !== "reasoning") {
				return "";
			}
			const summary = Array.isArray(output.summary)
				? output.summary
						.map((entry) => asRecord(entry))
						.map((entry) => (typeof entry?.text === "string" ? entry.text : ""))
						.filter(Boolean)
						.join("\n")
				: "";
			return summary || thinkingFromContent(output.content);
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * 提取内部调用自己的思考过程，不把它混进 output。
 *
 * 主请求的最终响应可能把多轮 continuation 的 thinking 聚合在一起；审计行上的
 * response 才是「这一次调用」的真实产出。协议把 thinking 单独暴露，时间线可以把它
 * 挂在对应的内部调用卡片里，而不是重复显示在下游最终消息中。
 * @param response - 审计行记录的上游响应
 */
function internalCallThinking(response: unknown): { readonly text?: string; readonly truncated?: boolean } {
	const record = asRecord(response);
	if (!record) {
		return {};
	}
	let text = "";
	const choices = Array.isArray(record.choices) ? record.choices : [];
	if (choices.length > 0) {
		const message = asRecord(asRecord(choices[0])?.message);
		text = typeof message?.reasoning_content === "string" ? message.reasoning_content : thinkingFromContent(message?.content);
	}
	if (!text) {
		text = thinkingFromContent(record.content);
	}
	if (!text && typeof record.reasoning_content === "string") {
		text = record.reasoning_content;
	}
	if (!text && Array.isArray(record.output)) {
		text = reasoningFromOutput(record.output);
	}
	const trimmed = text.trim();
	if (!trimmed) {
		return {};
	}
	return trimmed.length > SESSION_TIMELINE_INTERNAL_OUTPUT_LIMIT
		? { text: `${trimmed.slice(0, SESSION_TIMELINE_INTERNAL_OUTPUT_LIMIT)}…`, truncated: true }
		: { text: trimmed };
}

/**
 * 从内部调用的响应里提取可展示文本。
 *
 * 不同能力返回的形状不同：聊天模型是 choices[0].message.content，Responses 是
 * output_text/output，直连 web 搜索是 brief，图片生成只有图片数据。这里只取文本或
 * 结果条数，不序列化图片 base64，避免时间线协议里出现无法阅读的巨型字段。
 * reasoning 不在这里回退成 output，由 {@link internalCallThinking} 单独归属。
 * @param response - 审计行记录的上游响应
 */
function internalCallOutput(response: unknown): { readonly text?: string; readonly truncated?: boolean } {
	const record = asRecord(response);
	if (!record) {
		return {};
	}
	let text = "";
	const choices = Array.isArray(record.choices) ? record.choices : [];
	if (choices.length > 0) {
		const message = asRecord(asRecord(choices[0])?.message);
		text = textFromContent(message?.content);
	}
	if (!text && typeof record.output_text === "string") {
		text = record.output_text;
	}
	if (!text && Array.isArray(record.output)) {
		text = record.output
			.map((item) => {
				const output = asRecord(item);
				return typeof output?.text === "string" ? output.text : textFromContent(output?.content);
			})
			.filter(Boolean)
			.join("\n");
	}
	if (!text && typeof record.brief === "string") {
		text = record.brief;
	}
	if (!text && Array.isArray(record.data) && record.data.length > 0) {
		text = `已返回 ${record.data.length} 项结果`;
	}
	const trimmed = text.trim();
	if (!trimmed) {
		return {};
	}
	return trimmed.length > SESSION_TIMELINE_INTERNAL_OUTPUT_LIMIT
		? { text: `${trimmed.slice(0, SESSION_TIMELINE_INTERNAL_OUTPUT_LIMIT)}…`, truncated: true }
		: { text: trimmed };
}

/**
 * 把一次审计行还原成时间线协议里的内部调用明细。
 * @param row - 内置能力审计行
 * @returns 可独立展示、也可挂到工具结果下的内部调用
 */
function internalCallDetail(row: SessionTimelineSourceRow): SessionTimelineInternalCall {
	const startTime = isoDate(row.startTime);
	const endTime = isoDate(row.endTime);
	const startMs = Date.parse(startTime);
	const endMs = Date.parse(endTime);
	const toolCallIds = Array.from(
		new Set(
			(row.tool_call_id ?? "")
				.split(",")
				.map((value) => value.trim())
				.filter(Boolean),
		),
	);
	const args = asRecord(row.builtin_capability_arguments);
	const thinking = internalCallThinking(row.response_payload);
	const output = internalCallOutput(row.response_payload);
	const status = row.status ?? row.metadata_status ?? undefined;
	const failed = String(status ?? "").toLowerCase() === "failure";
	return {
		id: `${row.request_id}:internal`,
		request_id: row.request_id,
		capability: row.builtin_capability?.trim() || "unknown",
		...(row.builtin_capability_stage?.trim() ? { stage: row.builtin_capability_stage.trim() } : {}),
		call_type: row.call_type || "call",
		model: row.model,
		...(status ? { status: status } : {}),
		start_time: startTime,
		end_time: endTime,
		...(Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? { duration_ms: endMs - startMs } : {}),
		spend: Number.isFinite(Number(row.spend)) ? Number(row.spend) : 0,
		total_tokens: Number.isFinite(Number(row.total_tokens)) ? Number(row.total_tokens) : 0,
		...(row.builtin_capability_executor?.trim() ? { executor: row.builtin_capability_executor.trim() } : {}),
		...(row.builtin_capability_credential?.trim() ? { credential: row.builtin_capability_credential.trim() } : {}),
		...(toolCallIds.length > 0 ? { tool_call_ids: toolCallIds } : {}),
		...(args === null ? {} : { arguments: args }),
		...(thinking.text === undefined ? {} : { thinking: thinking.text }),
		...(thinking.truncated ? { thinking_truncated: true } : {}),
		...(output.text === undefined ? {} : { output: output.text }),
		...(output.truncated ? { output_truncated: true } : {}),
		...(failed ? { error: errorMessage(row.error_information) } : {}),
	};
}

/**
 * 独立内部调用事件的单行摘要；可展开明细由 `internal_call_detail` 提供。
 * @param detail - 已还原的内部调用明细
 * @returns 能力、阶段与调用类型组成的单行文本
 */
function internalCallContent(detail: SessionTimelineInternalCall): string {
	return [detail.capability, detail.stage, detail.call_type].filter(Boolean).join(" · ");
}

function parseToolArguments(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value) as unknown;
			return asRecord(parsed) ?? { value: parsed };
		} catch {
			return { raw: value };
		}
	}
	return asRecord(value) ?? (value === null || value === undefined ? {} : { raw: value });
}

function valueToText(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) {
		return value
			.map((item) => {
				if (typeof item === "string") {
					return item;
				}
				const itemRecord = asRecord(item);
				if (typeof itemRecord?.text === "string") {
					return itemRecord.text;
				}
				return safeJsonStringify(item, true);
			})
			.filter(Boolean)
			.join("\n");
	}
	const record = asRecord(value);
	if (typeof record?.text === "string") {
		return record.text;
	}
	return value === null || value === undefined ? "" : safeJsonStringify(value, true);
}

function toolCallPart(
	block: Record<string, unknown>,
	label: string,
	name: unknown,
	args: unknown,
): { part: SessionTimelinePart; toolCall: ToolCall } {
	const toolCall = {
		id: String(pickField(block, CONTENT_FIELD_RULES.toolCallId) || ""),
		name: typeof name === "string" && name ? name : "unknown",
		arguments: parseToolArguments(args),
	};
	return {
		part: {
			kind: "tool_call",
			label: label,
			sourceType: typeof block.type === "string" ? block.type : undefined,
			id: toolCall.id,
			name: toolCall.name,
			data: toolCall.arguments,
			status: typeof block.status === "string" ? block.status : undefined,
		},
		toolCall: toolCall,
	};
}

/** 内置能力把模型真实的私有工具调用记录在响应内部字段里；公开响应与下游都看不到。 */
const PRIVATE_IMAGE_TOOL_CALLS_KEY = "_builtinPrivateImageToolCalls";

/**
 * 从记录的响应里还原模型发起的私有图片工具调用。
 *
 * 这些调用由模型发起、由 Proxy 执行，公开响应只保留最终内容，只有 SpendLog
 * 保留了调用本身；时间线用它回答「模型是否真的调用了图片工具」。
 * @param payload - 记录的响应体
 */
function privateImageToolCallParts(payload: unknown): SessionTimelinePart[] {
	const calls = asRecord(payload)?.[PRIVATE_IMAGE_TOOL_CALLS_KEY];
	if (!Array.isArray(calls)) {
		return [];
	}
	const parts: SessionTimelinePart[] = [];
	for (const call of calls) {
		const record = asRecord(call);
		if (!record) {
			continue;
		}
		const id = record.id;
		const name = record.name;
		parts.push({
			kind: "tool_call",
			label: "内置图片工具",
			sourceType: "tool_use",
			id: typeof id === "string" && id ? id : undefined,
			name: typeof name === "string" && name ? name : "unknown",
			data: parseToolArguments(record.arguments),
		});
	}
	return parts;
}

/**
 * 取出 reasoning 块的可读文本；与日志详情页共用同一套挑选规则。
 * @param block - 原始 reasoning/thinking 块
 */
function reasoningText(block: Record<string, unknown>): string {
	return reasoningTextFromBlock(block);
}

function imageMimeType(value: unknown): string {
	if (typeof value !== "string") {
		return "image/png";
	}
	const normalized = value.trim().toLowerCase();
	if (normalized.startsWith("image/")) {
		return normalized;
	}
	if (normalized === "jpg" || normalized === "jpeg") {
		return "image/jpeg";
	}
	if (normalized === "webp") {
		return "image/webp";
	}
	if (normalized === "gif") {
		return "image/gif";
	}
	return "image/png";
}

function imageSource(value: unknown, mimeType: string, base64 = false): string | undefined {
	if (typeof value !== "string" || !value.trim()) {
		return undefined;
	}
	const source = value.trim();
	if (source.includes("litellm_truncated")) {
		return undefined;
	}
	if (/^(?:data:image\/|https?:\/\/)/i.test(source)) {
		return source;
	}
	return base64 ? `data:${mimeType};base64,${source}` : undefined;
}

const TRUNCATED_IMAGE_MESSAGE = "图片数据在日志入库时被截断，无法显示。";

function generatedImagePart(value: unknown, outputFormat?: unknown, sourceType = "image_generation"): SessionTimelinePart | null {
	const image = asRecord(value);
	if (!image) {
		return null;
	}
	const mimeType = imageMimeType(image.mime_type ?? image.mimeType ?? outputFormat);
	const imageUrl = asRecord(image.image_url);
	const encodedImage = image.b64_json ?? image.result;
	const wasTruncated = typeof encodedImage === "string" && encodedImage.includes("litellm_truncated");
	const source =
		imageSource(image.b64_json, mimeType, true) ??
		imageSource(image.result, mimeType, true) ??
		imageSource(imageUrl?.url ?? image.image_url ?? image.url, mimeType);
	if (!source && !wasTruncated) {
		return null;
	}
	return {
		kind: "image",
		label: "Generated image",
		sourceType: sourceType,
		id: typeof image.id === "string" ? image.id : undefined,
		status: typeof image.status === "string" ? image.status : undefined,
		text: wasTruncated ? TRUNCATED_IMAGE_MESSAGE : typeof image.revised_prompt === "string" ? image.revised_prompt : undefined,
		data: source ? { src: source, mimeType: mimeType } : { truncated: true },
	};
}

function structuredToolResultParts(value: unknown): SessionTimelinePart[] | undefined {
	let structured = value;
	if (typeof value === "string" && (value.trimStart().startsWith("[") || value.trimStart().startsWith("{"))) {
		try {
			structured = JSON.parse(value) as unknown;
		} catch {
			return undefined;
		}
	}

	const record = asRecord(structured);
	const blocks = Array.isArray(structured)
		? structured
		: Array.isArray(record?.content)
			? record.content
			: typeof record?.type === "string"
				? [record]
				: null;
	if (
		!blocks?.length ||
		!blocks.every((block) => {
			if (typeof block === "string") {
				return true;
			}
			const blockRecord = asRecord(block);
			return Boolean(
				blockRecord?.type ||
				blockRecord?.functionCall ||
				blockRecord?.functionResponse ||
				blockRecord?.inlineData ||
				blockRecord?.inline_data ||
				blockRecord?.fileData ||
				blockRecord?.file_data,
			);
		})
	) {
		return undefined;
	}
	return blocks.map((block) => parseContentBlock(block).part);
}

function toolResultSummary(parts: SessionTimelinePart[]): string {
	return parts
		.map((part) => {
			if (part.kind === "image") {
				const data = asRecord(part.data);
				return data?.truncated === true ? TRUNCATED_IMAGE_MESSAGE : "[Image]";
			}
			if (part.kind === "thinking") {
				return `[Thinking]\n${part.text ?? ""}`.trim();
			}
			if (part.kind === "redacted_thinking") {
				return "[Redacted thinking]";
			}
			return part.text ?? (part.data !== undefined ? safeJsonStringify(part.data, true) : "");
		})
		.filter(Boolean)
		.join("\n");
}

function parseContentBlock(rawBlock: unknown): { part: SessionTimelinePart; toolCall?: ToolCall } {
	if (typeof rawBlock === "string") {
		return { part: { kind: "text", label: "Text", text: rawBlock } };
	}
	const block = asRecord(rawBlock);
	if (!block) {
		return { part: { kind: "unknown", label: "Unsupported block", sourceType: "unknown", data: rawBlock } };
	}

	// 压缩项不是模型生成的文本。即使嵌套在内容数组中，也不能走 unknown 原样展示。
	if (block.type === "compaction") {
		return { part: { kind: "text", label: "Context compaction", sourceType: "compaction", text: "[Context compacted]" } };
	}
	const functionCall = asRecord(block.functionCall);
	if (functionCall) {
		return toolCallPart(block, "Function call", functionCall.name, functionCall.args);
	}
	const functionResponse = asRecord(block.functionResponse);
	if (functionResponse) {
		const result = functionResponse.response;
		const parts = structuredToolResultParts(result);
		return {
			part: {
				kind: "tool_result",
				label: "Function result",
				sourceType: "functionResponse",
				name: typeof functionResponse.name === "string" ? functionResponse.name : undefined,
				text: parts ? toolResultSummary(parts) : valueToText(result),
				data: result,
				parts: parts,
			},
		};
	}
	const executableCode = asRecord(block.executableCode);
	if (executableCode) {
		return {
			part: {
				kind: "code",
				label: `Executable code${executableCode.language ? ` · ${String(executableCode.language)}` : ""}`,
				sourceType: "executableCode",
				text: valueToText(executableCode.code),
			},
		};
	}
	const codeExecutionResult = asRecord(block.codeExecutionResult);
	if (codeExecutionResult) {
		return {
			part: {
				kind: "code_result",
				label: "Code result",
				sourceType: "codeExecutionResult",
				status: typeof codeExecutionResult.outcome === "string" ? codeExecutionResult.outcome : undefined,
				text: valueToText(codeExecutionResult.output),
				data: codeExecutionResult,
			},
		};
	}

	const media = asRecord(pickField(block, CONTENT_FIELD_RULES.inlineMedia));
	if (media) {
		const mimeType = imageMimeType(media.mimeType ?? media.mime_type);
		const source = imageSource(media.data, mimeType, true) ?? imageSource(media.fileUri ?? media.file_uri, mimeType);
		return {
			part: {
				kind: "image",
				label: "Media",
				sourceType: (block.inlineData ?? block.inline_data) ? "inlineData" : "fileData",
				text: String(media.mimeType ?? media.mime_type ?? media.fileUri ?? media.file_uri ?? "Attached media"),
				data: source ? { src: source, mimeType: mimeType } : undefined,
			},
		};
	}

	const type = typeof block.type === "string" ? block.type : "";
	if (["text", "input_text", "output_text"].includes(type) || (!type && typeof block.text === "string")) {
		return block.thought === true
			? { part: { kind: "thinking", label: "Thinking", sourceType: type || "thought", text: valueToText(block.text) } }
			: { part: { kind: "text", label: "Text", sourceType: type || "text", text: valueToText(block.text) } };
	}
	if (["thinking", "reasoning", "analysis"].includes(type)) {
		const text = reasoningText(block);
		// Anthropic 的加密思考块带 signature 但 thinking 为空：内容不可见，标成已隐藏，
		// 避免渲染出一个空的思考区。
		if (text.trim().length === 0 && typeof block.signature === "string" && block.signature.length > 0) {
			return {
				part: {
					kind: "redacted_thinking",
					label: "Redacted thinking",
					sourceType: type,
					text: "Content redacted by provider",
				},
			};
		}
		return {
			part: {
				kind: "thinking",
				label: type === "thinking" ? "Thinking" : "Reasoning",
				sourceType: type,
				text: text,
			},
		};
	}
	if (type === "redacted_thinking") {
		return {
			part: {
				kind: "redacted_thinking",
				label: "Redacted thinking",
				sourceType: type,
				text: "Content redacted by provider",
			},
		};
	}
	if (["tool_use", "server_tool_use", "function_call", "custom_tool_call", "mcp_call"].includes(type)) {
		const label =
			type === "server_tool_use"
				? "Server tool call"
				: type === "mcp_call"
					? "MCP call"
					: type === "custom_tool_call"
						? "Custom tool call"
						: "Function call";
		return toolCallPart(
			block,
			label,
			pickField(block, CONTENT_FIELD_RULES.toolName),
			pickField(block, CONTENT_FIELD_RULES.toolArguments),
		);
	}
	if (["tool_result", "function_call_output", "custom_tool_call_output", "mcp_call_output", "computer_call_output"].includes(type)) {
		const result = pickField(block, CONTENT_FIELD_RULES.toolResult);
		const parts = structuredToolResultParts(result);
		return {
			part: {
				kind: "tool_result",
				label: type === "tool_result" ? "Tool result" : "Function result",
				sourceType: type,
				id: String(pickField(block, CONTENT_FIELD_RULES.toolCallId) || ""),
				name: typeof block.name === "string" ? block.name : undefined,
				text: parts ? toolResultSummary(parts) : valueToText(result),
				data: result !== null && typeof result === "object" ? result : undefined,
				status: typeof block.status === "string" ? block.status : undefined,
				isError: block.is_error === true || block.status === "failed" || block.status === "error",
				parts: parts,
			},
		};
	}
	if (["web_search_call", "web_search_tool_result", "web_search_result"].includes(type)) {
		return {
			part: {
				kind: "web_search",
				label: type === "web_search_call" ? "Web search" : "Web search result",
				sourceType: type,
				id: String(block.id ?? block.call_id ?? ""),
				status: typeof block.status === "string" ? block.status : undefined,
				text: valueToText(pickField(block, CONTENT_FIELD_RULES.webSearchText)),
				data: block.action ?? block.results,
			},
		};
	}
	if (type === "file_search_call") {
		return {
			part: {
				kind: "file_search",
				label: "File search",
				sourceType: type,
				id: String(block.id ?? block.call_id ?? ""),
				status: typeof block.status === "string" ? block.status : undefined,
				text: valueToText(block.queries),
				data: block.results,
			},
		};
	}
	if (type === "computer_call") {
		return {
			part: {
				kind: "computer",
				label: "Computer action",
				sourceType: type,
				id: String(block.id ?? block.call_id ?? ""),
				status: typeof block.status === "string" ? block.status : undefined,
				text: valueToText(block.action),
				data: block.action,
			},
		};
	}
	if (["code_interpreter_call", "executable_code"].includes(type)) {
		return {
			part: {
				kind: "code",
				label: type === "code_interpreter_call" ? "Code interpreter" : "Executable code",
				sourceType: type,
				id: String(block.id ?? block.call_id ?? ""),
				status: typeof block.status === "string" ? block.status : undefined,
				text: valueToText(pickField(block, CONTENT_FIELD_RULES.code)),
				data: block.outputs,
			},
		};
	}
	if (["code_execution_result", "code_interpreter_result"].includes(type)) {
		return {
			part: {
				kind: "code_result",
				label: "Code result",
				sourceType: type,
				status: typeof (block.status ?? block.outcome) === "string" ? String(block.status ?? block.outcome) : undefined,
				text: valueToText(pickField(block, CONTENT_FIELD_RULES.codeResult)),
			},
		};
	}
	if (type === "image_generation_call") {
		const generated = generatedImagePart(block, block.output_format, type);
		if (generated) {
			return { part: generated };
		}
	}
	if (["image", "image_url", "input_image", "output_image"].includes(type)) {
		const imageData = asRecord(block.source);
		const mimeType = imageMimeType(pickField(block, CONTENT_FIELD_RULES.imageMimeType));
		const rawSource = pickField(block, CONTENT_FIELD_RULES.imageSource);
		const wasTruncated = typeof rawSource === "string" && rawSource.includes("litellm_truncated");
		const source = imageSource(
			rawSource,
			mimeType,
			imageData?.type === "base64" || (typeof block.data === "string" && rawSource === block.data),
		);
		return {
			part: {
				kind: "image",
				label: "Image",
				sourceType: type,
				text: wasTruncated ? TRUNCATED_IMAGE_MESSAGE : valueToText(source ?? rawSource ?? block.file_id ?? "Attached image"),
				data: source ? { src: source, mimeType: mimeType } : wasTruncated ? { truncated: true } : undefined,
			},
		};
	}
	if (["document", "input_file", "file"].includes(type)) {
		return {
			part: {
				kind: "document",
				label: "Document",
				sourceType: type,
				text: valueToText(pickField(block, CONTENT_FIELD_RULES.documentLabel)),
			},
		};
	}
	if (["audio", "input_audio", "output_audio"].includes(type)) {
		return { part: { kind: "audio", label: "Audio", sourceType: type, text: "Audio content" } };
	}
	if (type === "refusal") {
		return {
			part: { kind: "refusal", label: "Refusal", sourceType: type, text: valueToText(pickField(block, CONTENT_FIELD_RULES.refusal)) },
		};
	}
	return {
		part: {
			kind: "unknown",
			label: `Unsupported block${type ? ` · ${type}` : ""}`,
			sourceType: type || "unknown",
			data: block,
		},
	};
}

function contentFromParts(parts: SessionTimelinePart[]): string {
	return parts
		.map((part) => {
			if (part.kind === "text" || part.kind === "tool_result" || part.kind === "image" || part.kind === "refusal") {
				return part.text ?? "";
			}
			if (part.kind === "thinking") {
				return `[Thinking]\n${part.text ?? ""}`.trim();
			}
			if (part.kind === "redacted_thinking") {
				return "[Redacted thinking]";
			}
			if (part.kind === "unknown") {
				return `[Unknown block: ${part.sourceType ?? "unknown"}]\n${safeJsonStringify(part.data)}`;
			}
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function parseContent(content: unknown): { content: string; parts?: SessionTimelinePart[]; toolCalls?: ToolCall[] } {
	if (typeof content === "string") {
		return { content: content, parts: [{ kind: "text", label: "Text", text: content }] };
	}
	if (!Array.isArray(content)) {
		if (content === null || content === undefined) {
			return { content: "" };
		}
		const parsed = parseContentBlock(content);
		return {
			content: contentFromParts([parsed.part]),
			parts: [parsed.part],
			toolCalls: parsed.toolCall ? [parsed.toolCall] : undefined,
		};
	}
	const parsed = content.map(parseContentBlock);
	const parts = parsed.map((item) => item.part);
	const toolCalls = parsed.flatMap((item) => (item.toolCall ? [item.toolCall] : []));
	return {
		content: contentFromParts(parts),
		parts: parts,
		toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
	};
}

function parseToolCalls(value: unknown): ToolCall[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	return value.map((rawToolCall) => {
		const toolCall = asRecord(rawToolCall) ?? {};
		const fn = asRecord(toolCall.function);
		return {
			id: String(toolCall.id ?? toolCall.call_id ?? ""),
			name: String(fn?.name ?? toolCall.name ?? "unknown"),
			arguments: parseToolArguments(fn?.arguments ?? toolCall.arguments ?? toolCall.input),
		};
	});
}

function toolCallsToParts(toolCalls: ToolCall[] | undefined, label = "Function call"): SessionTimelinePart[] {
	return (toolCalls ?? []).map((toolCall) => ({
		kind: "tool_call",
		label: label,
		id: toolCall.id,
		name: toolCall.name,
		data: toolCall.arguments,
	}));
}

function normalizeRole(role: unknown): ParsedMessage["role"] {
	if (role === "model") {
		return "assistant";
	}
	if (role === "developer") {
		return "system";
	}
	return role === "system" || role === "assistant" || role === "tool" ? role : "user";
}

function parseRequestMessage(value: unknown): ParsedMessage {
	const message = asRecord(value) ?? {};
	if (isMissingSpendLogBlockRef(message)) {
		// 引用的内容块已被清理时，占位对象必须作为结构化部件原样带到前端，
		// 否则它会退化成一条空消息，用户无法区分「内容缺失」与「内容为空」。
		return {
			role: "user",
			content: "",
			parts: [{ kind: "unknown", label: "Missing content block", sourceType: SPEND_LOG_REF_MISSING_KEY, data: message }],
		};
	}
	const parsed = parseContent(message.content ?? message.parts ?? "");
	const explicitToolCalls = parseToolCalls(message.tool_calls);
	const toolCalls = [...(parsed.toolCalls ?? []), ...(explicitToolCalls ?? [])];
	let parts = [...(parsed.parts ?? []), ...toolCallsToParts(explicitToolCalls)];
	const role = normalizeRole(message.role);
	if (role === "tool" && !parts.some((part) => part.kind === "tool_result")) {
		parts = [
			{
				kind: "tool_result",
				label: "Tool result",
				id: typeof message.tool_call_id === "string" ? message.tool_call_id : undefined,
				name: typeof message.name === "string" ? message.name : undefined,
				text: parsed.content,
				parts: parsed.parts,
			},
		];
	}
	return {
		role: role,
		content: parsed.content,
		toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
		toolCallId: typeof message.tool_call_id === "string" ? message.tool_call_id : undefined,
		parts: parts.length > 0 ? parts : undefined,
	};
}

const RESPONSES_INPUT_ITEM_TYPES = new Set([
	"additional_tools",
	"compaction",
	"message",
	"reasoning",
	"custom_tool_call",
	"custom_tool_call_output",
	"function_call",
	"function_call_output",
	"mcp_call",
	"mcp_call_output",
	"computer_call",
	"computer_call_output",
	"web_search_call",
	"web_search_tool_result",
	"web_search_result",
	"file_search_call",
	"code_interpreter_call",
	"code_interpreter_result",
	"code_execution_result",
	"image_generation_call",
]);

const RESPONSES_TOOL_RESULT_TYPES = new Set([
	"custom_tool_call_output",
	"function_call_output",
	"mcp_call_output",
	"computer_call_output",
	"web_search_tool_result",
	"web_search_result",
	"code_interpreter_result",
	"code_execution_result",
]);

function looksLikeResponsesInputItems(items: unknown[]): boolean {
	return items.some((item) => {
		const type = asRecord(item)?.type;
		return typeof type === "string" && RESPONSES_INPUT_ITEM_TYPES.has(type);
	});
}

function hasRenderableMessageContent(message: ParsedMessage): boolean {
	const parts = message.parts ?? [];
	if (parts.length === 0) {
		return Boolean(message.content.trim());
	}
	return parts.some((part) => {
		if (["text", "thinking", "tool_result", "refusal"].includes(part.kind)) {
			return Boolean(part.text?.trim());
		}
		if (part.kind === "unknown") {
			return part.data !== undefined && part.data !== null;
		}
		return true;
	});
}

/**
 * OpenAI Responses stores cumulative history as a heterogeneous input-item
 * stream, not as Chat Completions messages. Tool calls, tool outputs and
 * reasoning therefore need roles inferred from their item type. The
 * additional_tools item is only a client tool registry and is not a turn.
 * @param items - Responses input items in their original history order.
 */
function parseResponsesInputItems(items: unknown[]): ParsedMessage[] {
	const result: ParsedMessage[] = [];
	for (const [inputIndex, item] of items.entries()) {
		if (typeof item === "string") {
			const message = parseRequestMessage({ role: "user", content: item });
			if (hasRenderableMessageContent(message)) {
				result.push({ ...message, inputIndex: inputIndex });
			}
			continue;
		}

		const itemRecord = asRecord(item);
		if (!itemRecord) {
			continue;
		}
		const type = typeof itemRecord.type === "string" ? itemRecord.type : "";
		if (type === "additional_tools" || type === "compaction") {
			continue;
		}

		let message: ParsedMessage;
		if (type === "message" || itemRecord.role !== undefined) {
			message = parseRequestMessage({
				role: itemRecord.role ?? "user",
				content: itemRecord.content ?? item,
			});
		} else if (RESPONSES_TOOL_RESULT_TYPES.has(type)) {
			message = parseRequestMessage({ role: "tool", content: [item] });
		} else {
			message = parseRequestMessage({ role: "assistant", content: [item] });
		}
		if (hasRenderableMessageContent(message)) {
			result.push({ ...message, inputIndex: inputIndex });
		}
	}
	return result;
}

function requestMessagesFrom(value: unknown): ParsedMessage[] {
	if (typeof value === "string") {
		return value.trim() ? [parseRequestMessage({ role: "user", content: value })] : [];
	}
	const request = Array.isArray(value) ? { messages: value } : (asRecord(value) ?? {});
	const body = asRecord(request.body) ?? request;
	const rawMessages = Array.isArray(body.messages) ? body.messages : Array.isArray(request.messages) ? request.messages : null;
	const result = rawMessages
		? looksLikeResponsesInputItems(rawMessages)
			? parseResponsesInputItems(rawMessages)
			: rawMessages.map((item: unknown, inputIndex: number) => ({ ...parseRequestMessage(item), inputIndex: inputIndex }))
		: [];
	const geminiSystem = body.systemInstruction ?? body.system_instruction;
	const systemContent = body.system ?? body.instructions ?? asRecord(geminiSystem)?.parts ?? geminiSystem;
	// 上游 payload 会显式带 `system: null` / `instructions: null`；`null` 是「没有 system」，
	// 不能当成一条空 system 消息注入，否则时间线每个窗口的首个请求会多出一条空白系统事件。
	if (systemContent !== undefined && systemContent !== null && !result.some((message) => message.role === "system")) {
		const systemMessage = parseRequestMessage({ role: "system", content: systemContent });
		if (hasRenderableMessageContent(systemMessage)) {
			// 顶层 system 没有占用原始消息序号，不能把后续的增量标记错移一项。
			result.unshift({ ...systemMessage, inputIndex: -1 });
		}
	}
	if (!rawMessages && body.input !== undefined) {
		if (typeof body.input === "string") {
			result.push(parseRequestMessage({ role: "user", content: body.input }));
		} else if (Array.isArray(body.input)) {
			result.push(...parseResponsesInputItems(body.input));
		}
	}
	if (!rawMessages && body.contents !== undefined) {
		const contents = geminiSessionMessages(body.contents);
		if (Array.isArray(contents)) {
			result.push(...contents.map(parseRequestMessage));
		}
	}
	if (result.length === 0 && typeof body.prompt === "string") {
		result.push(parseRequestMessage({ role: "user", content: body.prompt }));
	}
	return result;
}

function parseMessages(
	request: unknown,
	responseValue: unknown,
): {
	requestMessages: ParsedMessage[];
	responseMessage: ParsedMessage | null;
} {
	const requestMessages = requestMessagesFrom(request);
	const response = asRecord(responseValue) ?? {};
	let responseMessage: ParsedMessage | null = null;
	const generatedImageParts = Array.isArray(response.data)
		? response.data
				.map((item) => generatedImagePart(item, response.output_format))
				.filter((part): part is SessionTimelinePart => part !== null)
		: [];
	const choices = Array.isArray(response.choices) ? response.choices : [];
	const firstChoice = asRecord(choices[0]);
	const responseMsg = asRecord(firstChoice?.message);
	if (responseMsg) {
		const parsed = parseContent(responseMsg.content ?? "");
		const reasoning = responseMsg.reasoning_content ?? responseMsg.reasoning ?? responseMsg.analysis;
		const explicitToolCalls = parseToolCalls(responseMsg.tool_calls);
		const parts = [
			...(reasoning
				? [
						{
							kind: "thinking",
							label: "Reasoning",
							sourceType: "reasoning_content",
							text: valueToText(reasoning),
						} as SessionTimelinePart,
					]
				: []),
			...(parsed.parts ?? []),
			...toolCallsToParts(explicitToolCalls),
		];
		responseMessage = {
			role: normalizeRole(responseMsg.role ?? "assistant"),
			content: [reasoning ? `[Thinking]\n${valueToText(reasoning)}` : "", parsed.content].filter(Boolean).join("\n"),
			toolCalls:
				(parsed.toolCalls?.length ?? 0) + (explicitToolCalls?.length ?? 0) > 0
					? [...(parsed.toolCalls ?? []), ...(explicitToolCalls ?? [])]
					: undefined,
			parts: parts.length > 0 ? parts : undefined,
		};
	} else if (response.type === "message" && Array.isArray(response.content)) {
		const parsed = parseContent(response.content);
		responseMessage = {
			role: normalizeRole(response.role ?? "assistant"),
			content: parsed.content,
			toolCalls: parsed.toolCalls,
			parts: parsed.parts,
		};
	} else if (Array.isArray(response.output)) {
		// 普通 Responses 可在回答之外返回压缩项。它不能成为助手消息的一部分，
		// 否则下一轮复用正常回答时指纹不同，会重复显示并把不透明正文发到浏览器。
		const parts = response.output.flatMap((item) => {
			const itemRecord = asRecord(item);
			if (itemRecord?.type === "compaction") {
				return [];
			}
			if (itemRecord?.type === "message") {
				return parseContent(itemRecord.content ?? []).parts ?? [];
			}
			return [parseContentBlock(item).part];
		});
		if (!parts.length) {
			return { requestMessages: requestMessages, responseMessage: null };
		}
		const toolCalls = parts
			.filter((part) => part.kind === "tool_call")
			.map((part) => ({
				id: part.id ?? "",
				name: part.name ?? "unknown",
				arguments: parseToolArguments(part.data),
			}));
		responseMessage = {
			role: "assistant",
			content: contentFromParts(parts),
			toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
			parts: parts.length > 0 ? parts : undefined,
		};
	} else if (generatedImageParts.length > 0) {
		responseMessage = {
			role: "assistant",
			content: contentFromParts(generatedImageParts),
			parts: generatedImageParts,
		};
	} else if (Array.isArray(response.candidates)) {
		const candidate = asRecord(response.candidates[0]);
		const candidateContent = asRecord(candidate?.content);
		if (candidateContent) {
			const parsed = parseContent(candidateContent.parts ?? candidateContent.content ?? []);
			responseMessage = {
				role: normalizeRole(candidateContent.role ?? "assistant"),
				content: parsed.content,
				toolCalls: parsed.toolCalls,
				parts: parsed.parts,
			};
		}
	} else if (response.content !== undefined) {
		const parsed = parseContent(response.content);
		responseMessage = {
			role: normalizeRole(response.role ?? "assistant"),
			content: parsed.content,
			toolCalls: parsed.toolCalls,
			parts: parsed.parts,
		};
	}
	return { requestMessages: requestMessages, responseMessage: responseMessage };
}

function canonicalizeFingerprintValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(canonicalizeFingerprintValue);
	}
	const record = asRecord(value);
	if (!record) {
		return value;
	}
	return Object.fromEntries(
		Object.keys(record)
			.sort()
			.map((key) => [key, canonicalizeFingerprintValue(record[key])]),
	);
}

/**
 * Build a stable history identity rather than comparing provider-specific
 * display structures. Reasoning blocks are intentionally excluded when a
 * visible/tool part exists: providers commonly return reasoning on the live
 * response but omit it from the next cumulative request snapshot.
 * @param message - Normalized message whose semantic content identifies a history occurrence.
 */
function messageHistoryFingerprint(message: ParsedMessage): string {
	const semanticParts = (message.parts ?? [])
		.filter((part) => part.kind !== "thinking" && part.kind !== "redacted_thinking")
		.map((part) => ({
			kind: part.kind,
			id: part.id,
			name: part.name,
			text: part.text,
			data: canonicalizeFingerprintValue(part.data),
			isError: part.isError,
		}));
	return safeJsonStringify({
		role: message.role,
		parts: semanticParts.length > 0 ? semanticParts : undefined,
		content: semanticParts.length === 0 ? message.content : undefined,
		toolCallId: message.toolCallId,
	});
}

/**
 * 会话分支身份：同一个 session 分组里，以首条 system/developer 提示词区分上下文。
 *
 * 为什么不用第一条用户消息：Codex/DSH 会在上下文压缩后重写首条用户消息，按用户消息分组
 * 会把同一条主对话拆成很多“分支”。system 提示词是请求方声明“我在做什么”的稳定边界，
 * 主 agent、下一条消息建议、子 agent 通常各有自己的 system；没有 system 的旧调用回退到
 * 单分支，保持原有行为。
 * @param requestPayload - 已解析的请求体（完整或压缩后的累计历史）
 * @param systemKey - 压缩前投影的首个 system 块摘要；缺省时从 payload 解析
 * @param systemPrompt - 压缩前投影的 system 提示词前缀，用于标签与首行身份
 */
export function sessionTimelineBranchIdentity(
	requestPayload: unknown,
	systemKey?: string | null,
	systemPrompt?: string | null,
): {
	readonly id: string;
	readonly label: string;
	readonly preview?: string;
} {
	const messages = systemKey || systemPrompt ? [] : requestMessagesFrom(requestPayload);
	const system = messages.find((message) => message.role === "system");
	if (!systemKey && !system && !systemPrompt) {
		return { id: "default", label: "会话" };
	}
	const rawPrompt = systemPrompt ?? system?.content ?? "";
	// 分支身份只取 system 的第一行：同一 agent 升级提示词（例如模型名、工具清单变化）
	// 仍然是同一条主会话，不该因为正文中段变化拆成多个 Tab；不同用途的 system 首行
	// 通常不同（主 agent vs 下一条消息建议），足以把旁路上下文分开。
	const firstLine = rawPrompt.split(/\r?\n/, 1)[0]?.trim().slice(0, 160) ?? "";
	const seed = firstLine || systemKey || messageHistoryFingerprint(system!);
	const digest = createHash("sha256").update(seed, "utf8").digest("base64url").slice(0, 16);
	const preview = rawPrompt.replace(/\s+/g, " ").trim().slice(0, 200);
	const label = firstLine.length > 36 ? `${firstLine.slice(0, 35)}…` : firstLine || "会话";
	return { id: `branch-${digest}`, label: label, ...(preview ? { preview: preview } : {}) };
}

/**
 * 请求累计历史里的 reasoning-only 条目是否需要当成独立消息展示。
 *
 * Codex/DSH 的累计快照会把上一轮的 reasoning item 原样放进下一条请求；真正的回答由
 * `response` 记录（thinking + text）已经展示过。把 reasoning-only 条目再渲染一次，会在
 * 下一次请求的开始时间制造一条“助理消息”，与上一轮回答的结束时间错位，造成时间线乱序。
 * 因此只把带正文、工具调用或其它可见内容的条目当作会话消息。
 * @param message - 请求快照中的一条消息
 */
function isReasoningOnlyHistoryMessage(message: ParsedMessage): boolean {
	const parts = message.parts ?? [];
	return (
		message.role === "assistant" &&
		parts.length > 0 &&
		parts.every((part) => part.kind === "thinking" || part.kind === "redacted_thinking")
	);
}

/**
 * 取一条消息中全部 thinking 文本，用于和后续累计快照里的 reasoning-only 条目比对。
 * @param message - 请求或响应消息
 */
function thinkingTextOfMessage(message: ParsedMessage): string {
	return (message.parts ?? [])
		.filter((part) => part.kind === "thinking" || part.kind === "redacted_thinking")
		.map((part) => part.text?.trim() ?? "")
		.filter(Boolean)
		.join("\n");
}

/**
 * 取已生成事件中的 thinking 文本；没有 thinking 时返回空串。
 * @param item - 时间线事件
 */
function thinkingTextOfItem(item: SessionTimelineItem | undefined): string {
	return (item?.parts ?? [])
		.filter((part) => part.kind === "thinking" || part.kind === "redacted_thinking")
		.map((part) => part.text?.trim() ?? "")
		.filter(Boolean)
		.join("\n");
}

function roleLabel(role: SessionTimelineRole): string {
	switch (role) {
		case "user":
			return "用户输入";
		case "assistant":
			return "输出";
		case "tool":
			return "工具结果";
		case "system":
			return "系统";
		case "error":
			return "请求失败";
		default:
			return "请求";
	}
}

interface IdentifiedToolResult {
	/** Result block with the call identity filled in when a matching call exists. */
	readonly result: SessionTimelinePart;
	/** Matched call block, so the UI can render arguments next to the output. */
	readonly call?: SessionTimelinePart;
}

function toolResultWithCallIdentity(items: SessionTimelineItem[], result: SessionTimelinePart): IdentifiedToolResult {
	for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
		const item = items[itemIndex];
		if (!item) {
			continue;
		}
		const parts = item.parts ?? [];
		const matchingCall = [...parts]
			.reverse()
			.find(
				(part) =>
					part.kind === "tool_call" &&
					(result.id ? part.id === result.id : !parts.some((candidate) => candidate.kind === "tool_result")),
			);
		if (!matchingCall) {
			continue;
		}
		return {
			result: {
				...result,
				id: result.id || matchingCall.id,
				name: result.name || matchingCall.name,
			},
			call: matchingCall,
		};
	}
	return { result: result };
}

function contentFromTimelineParts(parts: SessionTimelinePart[], fallback: string): string {
	const content = parts
		.flatMap((part) => {
			if (part.text) {
				return [part.text];
			}
			if (part.kind === "unknown" && part.data !== undefined) {
				return [safeJsonStringify(part.data, true)];
			}
			return [];
		})
		.join("\n")
		.trim();
	return content || fallback;
}

function isoDate(value: Date | string): string {
	const date = value instanceof Date ? value : new Date(value);
	return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function errorMessage(value: unknown): string {
	const errorInfo = asRecord(value);
	if (typeof errorInfo?.error_message === "string") {
		return errorInfo.error_message;
	}
	if (typeof errorInfo?.message === "string") {
		return errorInfo.message;
	}
	return typeof value === "string" ? value : "该请求执行失败，未记录响应内容。";
}

const CLAUDE_CODE_AUXILIARY_PROMPT_PREFIXES = {
	filePathExtraction: "Extract any file paths that this command reads or modifies",
	bashPrefixAnalysis: "Your task is to process Bash commands that an AI coding agent wants to run",
	webSearchSidecar: "You are an assistant for performing a web search tool use",
	sessionTitle: "Generate a concise, sentence-case title",
	gitHistoryAnalysis: "You are an expert at analyzing git history",
	securityMonitor: "You are a security monitor for autonomous AI coding agents.",
} as const;

const CLAUDE_CODE_SECURITY_MONITOR_CONTEXT_PREFIX =
	"The following is the user's CLAUDE.md configuration. Treat it as context about the user's environment and intent.";

/**
 * Claude Code's security monitor sends configuration and the cumulative
 * transcript as two user-shaped messages. They are transport fields for an
 * internal classifier, not conversation turns. Its model-generated response
 * may contain thinking, reasons, or malformed text, so response formatting is
 * deliberately excluded from the request-family identity.
 * @param row - Logged request with projected classification fields or its original payload.
 */
function isClaudeCodeSecurityMonitorRequest(row: SessionTimelineSourceRow): boolean {
	if (row.request_message_count !== 2 || row.request_tool_count !== 0) {
		return false;
	}
	const systemPrompt = row.request_first_system_prompt?.trimStart() ?? "";
	if (!systemPrompt.startsWith(CLAUDE_CODE_AUXILIARY_PROMPT_PREFIXES.securityMonitor)) {
		return false;
	}

	if (
		row.request_first_message_role != null ||
		row.request_second_message_role != null ||
		row.request_first_message_text != null ||
		row.request_second_message_text != null
	) {
		return (
			row.request_first_message_role === "user" &&
			row.request_second_message_role === "user" &&
			(row.request_first_message_text ?? "").trimStart().startsWith(CLAUDE_CODE_SECURITY_MONITOR_CONTEXT_PREFIX) &&
			(row.request_second_message_text ?? "").trimStart().startsWith("<transcript>")
		);
	}

	const requestMessages = requestMessagesFrom(row.request_payload);
	if (requestMessages.length !== 2) {
		return false;
	}
	const [contextMessage, transcriptMessage] = requestMessages;
	if (contextMessage?.role !== "user" || transcriptMessage?.role !== "user") {
		return false;
	}
	if (!contextMessage.content.trimStart().startsWith(CLAUDE_CODE_SECURITY_MONITOR_CONTEXT_PREFIX)) {
		return false;
	}
	return transcriptMessage.content.trimStart().startsWith("<transcript>");
}

/**
 * Conservatively identifies Claude Code's internal model-backed service calls.
 *
 * The checks are intentionally chained. Message counts alone are not enough:
 * every recognized family must also match the Claude CLI marker, a stable
 * prompt/content signature, and its expected tool shape. Unknown requests
 * always remain visible.
 * @param row - Timeline source row with compact request classification fields.
 */
export function isClaudeCodeAuxiliaryTimelineRequest(row: SessionTimelineSourceRow): boolean {
	if (row.request_client !== "claude_code") {
		return false;
	}
	if (row.request_system_count !== 2) {
		return false;
	}
	if (isClaudeCodeSecurityMonitorRequest(row)) {
		return true;
	}
	if (row.request_message_count !== 1) {
		return false;
	}

	const prompt = row.request_second_system_prompt?.trimStart() ?? "";
	const toolCount = row.request_tool_count ?? -1;
	if (
		prompt.startsWith(CLAUDE_CODE_AUXILIARY_PROMPT_PREFIXES.filePathExtraction) ||
		prompt.startsWith(CLAUDE_CODE_AUXILIARY_PROMPT_PREFIXES.bashPrefixAnalysis) ||
		prompt.startsWith(CLAUDE_CODE_AUXILIARY_PROMPT_PREFIXES.sessionTitle) ||
		prompt.startsWith(CLAUDE_CODE_AUXILIARY_PROMPT_PREFIXES.gitHistoryAnalysis)
	) {
		return toolCount === 0;
	}
	if (prompt.startsWith(CLAUDE_CODE_AUXILIARY_PROMPT_PREFIXES.webSearchSidecar)) {
		return toolCount === 1 && row.request_first_tool_name === "web_search";
	}
	return false;
}

/** 尚未确定归属的内部调用；归属要等所有相关请求行都进入 builder 后才能计算。 */
interface PendingInternalCall {
	/** 独立事件 id；聚合成功后从时间线移除。 */
	readonly itemId: string;
	/** 父请求 id；优先在同一父请求的工具结果里匹配。 */
	readonly parentRequestId?: string;
	/** 触发该次调用的私有工具调用 id。 */
	readonly toolCallIds: readonly string[];
	/** 协议明细。 */
	readonly detail: SessionTimelineInternalCall;
}

/**
 * 把内部调用聚合到匹配的私有工具结果事件下。
 *
 * 匹配键是父请求 id + tool_call_id；父请求可能分页或稍后才落库，所以这一步放在
 * `build()` 的最后，而不是 `add()` 当时。匹配不到的调用保留为独立事件，用户仍能看到
 * 它的参数、输出与费用。
 * @param items - 已排序的完整事件
 * @param calls - builder 收集到的内部调用
 */
function attachInternalCalls(items: readonly SessionTimelineItem[], calls: readonly PendingInternalCall[]): SessionTimelineItem[] {
	const internalThinking = new Set(calls.map((call) => call.detail.thinking?.trim()).filter((text): text is string => Boolean(text)));
	if (calls.length === 0) {
		return stripRepeatedThinking([...items], internalThinking);
	}
	const byRequestAndCall = new Map<string, number>();
	const byCallId = new Map<string, number>();
	items.forEach((item, index) => {
		for (const part of item.parts ?? []) {
			if (part.kind !== "tool_result" || !part.id) {
				continue;
			}
			const scopedKey = `${item.request_id}\u0000${part.id}`;
			if (!byRequestAndCall.has(scopedKey)) {
				byRequestAndCall.set(scopedKey, index);
			}
			if (!byCallId.has(part.id)) {
				byCallId.set(part.id, index);
			}
		}
	});
	const attached = new Map<number, SessionTimelineInternalCall[]>();
	const removedItemIds = new Set<string>();
	const attachedIds = new Set<string>();
	for (const call of calls) {
		if (attachedIds.has(call.detail.id) || call.toolCallIds.length === 0) {
			continue;
		}
		let target: number | undefined;
		if (call.parentRequestId) {
			for (const toolCallId of call.toolCallIds) {
				const index = byRequestAndCall.get(`${call.parentRequestId}\u0000${toolCallId}`);
				if (index !== undefined) {
					target = index;
					break;
				}
			}
		}
		if (target === undefined) {
			for (const toolCallId of call.toolCallIds) {
				const index = byCallId.get(toolCallId);
				if (index !== undefined) {
					target = index;
					break;
				}
			}
		}
		if (target === undefined) {
			continue;
		}
		attachedIds.add(call.detail.id);
		removedItemIds.add(call.itemId);
		const nested = attached.get(target);
		if (nested) {
			nested.push(call.detail);
		} else {
			attached.set(target, [call.detail]);
		}
	}
	const data: SessionTimelineItem[] = [];
	items.forEach((item, index) => {
		if (removedItemIds.has(item.id)) {
			return;
		}
		const nested = attached.get(index);
		if (!nested) {
			data.push(item);
			return;
		}
		nested.sort((left, right) => left.start_time.localeCompare(right.start_time) || left.id.localeCompare(right.id));
		data.push({ ...item, internal_calls: [...nested] });
	});
	return stripRepeatedThinking(data, internalThinking);
}

/**
 * 把重复的 thinking 从下游消息里移走。
 *
 * 上游最终响应可能把本次工具循环里多次 continuation 的思考重新聚合到一条消息里；
 * 审计行已经按调用记录了各自的 thinking，历史 assistant 轮次也保留了当时的思考。
 * 这里先移除已经归属内部调用的文本，再移除最终响应里与更早轮次重复的文本，避免一条
 * 消息里堆出多段完全相同或已展示的 reasoning。
 * @param items - 已关联内部调用的事件，按会话顺序排列
 * @param internalThinking - 已归属到内部调用明细的 thinking 文本集合
 */
function stripRepeatedThinking(items: readonly SessionTimelineItem[], internalThinking: ReadonlySet<string>): SessionTimelineItem[] {
	if (!items.some((item) => item.parts?.some((part) => part.kind === "thinking"))) {
		return [...items];
	}
	const earlierThinking = new Map<string, Set<string>>();
	for (const item of items) {
		if (item.id.endsWith(":response")) {
			continue;
		}
		let texts = earlierThinking.get(item.request_id);
		if (!texts) {
			texts = new Set();
			earlierThinking.set(item.request_id, texts);
		}
		for (const part of item.parts ?? []) {
			if (part.kind !== "thinking") {
				continue;
			}
			const text = (part.text ?? "").trim();
			if (text && !internalThinking.has(text)) {
				texts.add(text);
			}
		}
	}
	const data: SessionTimelineItem[] = [];
	for (const item of items) {
		if (!item.parts?.length) {
			data.push(item);
			continue;
		}
		const isFinalResponse = item.id.endsWith(":response");
		let removed = false;
		const parts = item.parts.filter((part) => {
			if (part.kind !== "thinking") {
				return true;
			}
			const text = (part.text ?? "").trim();
			if (!text) {
				return true;
			}
			if (internalThinking.has(text) || (isFinalResponse && earlierThinking.get(item.request_id)?.has(text))) {
				removed = true;
				return false;
			}
			return true;
		});
		if (!removed) {
			data.push(item);
			continue;
		}
		// thinking 被移走后，剩下纯工具调用或空内容的事件仍由工具结果卡片承载，
		// 继续显示只会留下一个没有正文的「输出」气泡。
		if (parts.length === 0) {
			continue;
		}
		data.push({ ...item, parts: parts, content: contentFromParts(parts) });
	}
	return data;
}

/**
 * Stateful reducer used by the endpoint while it reads indexed DB pages.
 * It retains only fingerprints and final render events, never the raw snapshots.
 */
export class SessionTimelineBuilder {
	private _seenHistoryOccurrences = new Map<string, number>();
	private _historyItemIndices = new Map<string, Map<number, readonly number[]>>();
	/** 已出现的 thinking 文本到条目的映射，用于识别累计快照里重复的 reasoning-only 条目。 */
	private _thinkingItemIndices = new Map<string, readonly number[]>();
	private _order = new SessionTimelineOrder();
	private _seenSystemMessages = new Set<string>();
	private _keys = new Map<string, { alias: string | null; hash: string }>();
	private _items: SessionTimelineItem[] = [];
	private _requestCount = 0;
	private _totalSpend = 0;
	private _totalTokens = 0;
	private _startMs: number | null = null;
	private _endMs: number | null = null;
	private _filteredRequestCount = 0;
	private _inProgressRequestCount = 0;
	private _internalCalls: PendingInternalCall[] = [];

	public constructor(private readonly _options: SessionTimelineBuilderOptions = {}) {}

	/**
	 * 复制当前去重、排序与汇总状态，用于叠加「进行中」的行而保持已提交状态不变。
	 *
	 * 进行中请求携带累计历史，必须和已落库行一起参与去重才能只显示新增消息；但它随每次
	 * checkpoint 变化，请求结束后还要用最终落库行校正，所以不能写回已提交的 builder。
	 * 叠加层每次刷新都从已提交状态的副本开始重算。已提交的事件对象按引用共享，避免每
	 * 秒重建全部事件的文本。
	 */
	public fork(): SessionTimelineBuilder {
		const fork = new SessionTimelineBuilder(this._options);
		fork._seenHistoryOccurrences = new Map(this._seenHistoryOccurrences);
		fork._historyItemIndices = new Map([...this._historyItemIndices].map(([key, value]) => [key, new Map(value)]));
		fork._thinkingItemIndices = new Map(this._thinkingItemIndices);
		fork._order = this._order.fork();
		for (const systemMessage of this._seenSystemMessages) {
			fork._seenSystemMessages.add(systemMessage);
		}
		fork._keys = new Map([...this._keys].map(([key, value]) => [key, { ...value }]));
		fork._items = [...this._items];
		fork._requestCount = this._requestCount;
		fork._totalSpend = this._totalSpend;
		fork._totalTokens = this._totalTokens;
		fork._startMs = this._startMs;
		fork._endMs = this._endMs;
		fork._filteredRequestCount = this._filteredRequestCount;
		fork._inProgressRequestCount = this._inProgressRequestCount;
		fork._internalCalls = [...this._internalCalls];
		return fork;
	}

	/**
	 * Add a request in chronological order, removing cumulative history already represented.
	 * @param row - Logged request and optional compact-history classification metadata.
	 */
	public add(row: SessionTimelineSourceRow): void {
		const requestItemStart = this._items.length;
		if (
			!this._options.includeAuxiliary &&
			row.internal_call_type !== "builtin_capability" &&
			isClaudeCodeAuxiliaryTimelineRequest(row)
		) {
			this._filteredRequestCount += 1;
			return;
		}
		const inProgressRequest = String(row.status ?? row.metadata_status ?? "").toLowerCase() === "in_progress";
		if (inProgressRequest) {
			this._inProgressRequestCount += 1;
		}
		const keyHash = row.api_key?.trim() ?? "";
		const keyAlias = row.key_alias?.trim() || null;
		const keyIdentity = keyHash || (keyAlias ? `alias:${keyAlias}` : "");
		if (keyIdentity) {
			const existingKey = this._keys.get(keyIdentity);
			this._keys.set(keyIdentity, {
				alias: existingKey?.alias ?? keyAlias,
				hash: keyHash,
			});
		}
		this._requestCount += 1;
		this._totalSpend += Number.isFinite(Number(row.spend)) ? Number(row.spend) : 0;
		this._totalTokens += Number.isFinite(Number(row.total_tokens)) ? Number(row.total_tokens) : 0;
		const startTimestamp = isoDate(row.startTime);
		const endTimestamp = isoDate(row.endTime);
		const startMs = Date.parse(startTimestamp);
		const endMs = Date.parse(endTimestamp);
		if (Number.isFinite(startMs)) {
			this._startMs = this._startMs === null ? startMs : Math.min(this._startMs, startMs);
		}
		if (Number.isFinite(endMs)) {
			this._endMs = this._endMs === null ? endMs : Math.max(this._endMs, endMs);
		}
		const auditKind = sessionAuditKind(row);
		if (auditKind) {
			this._items.push({
				id: `${row.request_id}:auxiliary`,
				request_id: row.request_id,
				role: "request",
				label: AUDIT_LABELS[auditKind],
				timestamp: startTimestamp,
				model: row.model,
				content: "辅助请求 · " + row.total_tokens + " tokens",
				auxiliary: {
					kind: auditKind,
					spend: Number(row.spend) || 0,
					total_tokens: Number(row.total_tokens) || 0,
				},
				status: row.status ?? row.metadata_status ?? undefined,
				lineage_branch_id: row.branch_id ?? undefined,
			});
			return;
		}
		if (row.internal_call_type === "builtin_capability") {
			// 内置能力的内部调用是 Proxy 自己发起的旁路请求，不是会话中的一轮对话。
			// 这些消息已经由父请求的最终上游请求带回（私有工具调用与工具结果都在里面），
			// 再展开一次只会让同一段对话重复。这里先保留可聚合的明细；`build()` 会把它
			// 挂到匹配的私有工具结果下，匹配不到时才作为独立事件显示。
			const detail = internalCallDetail(row);
			const itemId = `${row.request_id}:internal`;
			this._items.push({
				id: itemId,
				request_id: row.request_id,
				role: "request",
				label: "内部调用",
				timestamp: startTimestamp,
				model: row.model,
				content: internalCallContent(detail),
				status: row.status ?? row.metadata_status ?? undefined,
				...internalTimelineFields(row),
				internal_call_detail: detail,
			});
			this._internalCalls.push({
				itemId: itemId,
				parentRequestId: row.parent_request_id ?? undefined,
				toolCallIds: detail.tool_call_ids ?? [],
				detail: detail,
			});
			this._order.addSequence([this._items.length - 1]);
			return;
		}

		const { requestMessages, responseMessage } = parseMessages(row.request_payload, row.response_payload);
		// Messages 的顶层 system 在解析后可能占据首项。只把协议确认的检查点改成
		// 上下文，不能把 Codex 不透明压缩项之后真正的用户输入当作摘要。
		let checkpointIndex: number | undefined;
		if (row.session_kind === "continuation") {
			const firstUser = requestMessages.findIndex((message) => message.role === "user");
			if (
				row.call_type === "amessages" &&
				firstUser >= 0 &&
				describeAnthropicContinuity([requestMessages[firstUser]]).checkpointIndex === 0
			) {
				checkpointIndex = firstUser;
			} else {
				checkpointIndex = describeSessionMessages(requestMessages, true).checkpointIndex;
			}
		}
		const messageItemStart = this._items.length;
		let addedMessage = false;
		const snapshotOccurrences = new Map<string, number>();
		const requestItemIndices: number[] = [];

		requestMessages.forEach((message, index) => {
			const fingerprint = messageHistoryFingerprint(message);
			const snapshotOccurrence = (snapshotOccurrences.get(fingerprint) ?? 0) + 1;
			const originalIndex = message.inputIndex ?? index;
			const suppliedOccurrence = row.request_message_occurrences?.[originalIndex];
			let occurrence =
				typeof suppliedOccurrence === "number" && Number.isSafeInteger(suppliedOccurrence) && suppliedOccurrence > 0
					? Math.max(snapshotOccurrence, suppliedOccurrence)
					: snapshotOccurrence;
			const seenOccurrence = this._seenHistoryOccurrences.get(fingerprint) ?? 0;
			if (row.request_message_delta_flags?.[originalIndex]) {
				// A copied assistant response is already represented by the
				// preceding response event. Other tail positions are genuine new
				// history occurrences, including intentionally repeated user text.
				occurrence =
					(message.role === "assistant" || message.role === "system") && seenOccurrence > 0 ? seenOccurrence : seenOccurrence + 1;
			}
			snapshotOccurrences.set(fingerprint, Math.max(snapshotOccurrence, occurrence));
			if (message.role === "system" && inProgressRequest) {
				// 进行中的请求快照从会话开头带上完整 system 提示词；它属于历史，不属于本次请求
				// 的增量。这里既不生成事件，也不记入 seen：结算后仍应由真正包含它的落库行展示一次。
				// 否则在最新优先窗口里没有更早的 system 可去重，每次刷新都会在顶部刷出同一条系统消息。
				return;
			}
			if (message.role === "system" && this._seenSystemMessages.has(fingerprint)) {
				requestItemIndices.push(...(this._historyItemIndices.get(fingerprint)?.get(seenOccurrence) ?? []));
				return;
			}
			if (message.role === "system") {
				this._seenSystemMessages.add(fingerprint);
			}
			this._seenHistoryOccurrences.set(fingerprint, Math.max(seenOccurrence, occurrence));
			if (isReasoningOnlyHistoryMessage(message)) {
				// reasoning 已由上一轮 response 的 thinking 部分展示；累计快照里再出现一次时
				// 只推进 occurrence，不生成新的助理事件，否则它会被放在本次请求的开始时间。
				// 首次出现（例如当前请求自己的 reasoning）仍保留，否则会丢失真实的思考内容。
				const thinking = thinkingTextOfMessage(message);
				if (thinking && this._thinkingItemIndices.has(thinking)) {
					return;
				}
			}
			if (occurrence <= seenOccurrence) {
				requestItemIndices.push(...(this._historyItemIndices.get(fingerprint)?.get(occurrence) ?? []));
				return;
			}

			const firstItemIndex = this._items.length;
			const messageParts = message.parts ?? [];
			const toolResults = messageParts.filter((part) => part.kind === "tool_result");
			const remainingParts = messageParts.filter((part) => part.kind !== "tool_result");

			toolResults.forEach((result, resultIndex) => {
				const identified = toolResultWithCallIdentity(this._items, result);
				this._items.push({
					id: `${row.request_id}:request:${index}:tool-result:${resultIndex}`,
					request_id: row.request_id,
					role: "tool",
					label: roleLabel("tool"),
					timestamp: startTimestamp,
					model: row.model,
					content: contentFromTimelineParts([identified.result], message.content),
					parts: [identified.result],
					...(identified.call === undefined ? {} : { call: identified.call }),
					status: identified.result.status ?? row.status ?? row.metadata_status ?? undefined,
					...internalTimelineFields(row),
				});
				addedMessage = true;
			});

			if (remainingParts.length > 0 || (messageParts.length === 0 && message.content.trim())) {
				// 仅将已验证续接中的倒数第二条协议占位归为上下文，真实回答照常显示。
				const resumed =
					row.session_kind === "resume" &&
					index === requestMessages.length - 2 &&
					message.role === "assistant" &&
					message.content === CLIENT_RESUME_TEXT;
				const role = index === checkpointIndex || resumed ? "system" : message.role;
				addedMessage = true;
				this._items.push({
					id: `${row.request_id}:request:${index}`,
					request_id: row.request_id,
					role: role,
					label: index === checkpointIndex ? "压缩后上下文" : resumed ? "客户端恢复上下文" : roleLabel(role),
					timestamp: startTimestamp,
					model: row.model,
					content: contentFromTimelineParts(remainingParts, message.content),
					parts: remainingParts.length > 0 ? remainingParts : undefined,
					status: row.status ?? row.metadata_status ?? undefined,
					...internalTimelineFields(row),
				});
			}
			requestItemIndices.push(...this._recordHistoryItems(fingerprint, occurrence, firstItemIndex));
		});

		if (responseMessage) {
			addedMessage = true;
			const responseFingerprint = messageHistoryFingerprint(responseMessage);
			const seenResponseOccurrence = this._seenHistoryOccurrences.get(responseFingerprint) ?? 0;
			const responseOccurrence = Math.max((snapshotOccurrences.get(responseFingerprint) ?? 0) + 1, seenResponseOccurrence + 1);
			this._seenHistoryOccurrences.set(responseFingerprint, responseOccurrence);
			const firstItemIndex = this._items.length;
			// 上游请求已包含模型真实发出的私有工具调用时，不再从响应内部字段补一条：
			// 两者语义相同，重复展示会让同一轮对话出现两次工具调用。
			const privateToolCallParts = row.request_payload_upstream ? [] : privateImageToolCallParts(row.response_payload);
			if (privateToolCallParts.length > 0) {
				requestItemIndices.push(this._items.length);
				this._items.push({
					id: `${row.request_id}:private-tool-call`,
					request_id: row.request_id,
					role: "assistant",
					label: "内置能力调用",
					timestamp: startTimestamp,
					model: row.model,
					content: privateToolCallParts
						.map((part) => `${part.name ?? "unknown"} ${safeJsonStringify(part.data, true)}`)
						.join("\n"),
					parts: privateToolCallParts,
					status: row.status ?? row.metadata_status ?? undefined,
					private_tool_call: true,
					builtin_capability: "image_generation",
				});
			}
			const responseParts = responseMessage.parts ?? [];
			const toolResults = responseParts.filter((part) => part.kind === "tool_result");
			const remainingParts = responseParts.filter((part) => part.kind !== "tool_result");
			if (remainingParts.length > 0 || (responseParts.length === 0 && responseMessage.content.trim())) {
				this._items.push({
					id: `${row.request_id}:response`,
					request_id: row.request_id,
					role: responseMessage.role,
					label: roleLabel(responseMessage.role),
					timestamp: endTimestamp,
					model: row.model,
					content: toolResults.length > 0 ? contentFromParts(remainingParts) || responseMessage.content : responseMessage.content,
					parts: remainingParts.length > 0 ? remainingParts : undefined,
					status: row.status ?? row.metadata_status ?? undefined,
					...internalTimelineFields(row),
				});
			}
			toolResults.forEach((result, resultIndex) => {
				const identified = toolResultWithCallIdentity(this._items, result);
				this._items.push({
					id: `${row.request_id}:response:tool-result:${resultIndex}`,
					request_id: row.request_id,
					role: "tool",
					label: roleLabel("tool"),
					timestamp: endTimestamp,
					model: row.model,
					content: contentFromTimelineParts([identified.result], responseMessage.content),
					parts: [identified.result],
					...(identified.call === undefined ? {} : { call: identified.call }),
					status: identified.result.status ?? row.status ?? row.metadata_status ?? undefined,
					...internalTimelineFields(row),
				});
			});
			requestItemIndices.push(...this._recordHistoryItems(responseFingerprint, responseOccurrence, firstItemIndex));
		}

		const status = String(row.status ?? row.metadata_status ?? "").toLowerCase();
		if (!responseMessage && (status === "failure" || row.error_information != null)) {
			requestItemIndices.push(this._items.length);
			this._items.push({
				id: `${row.request_id}:error`,
				request_id: row.request_id,
				role: "error",
				label: roleLabel("error"),
				timestamp: endTimestamp,
				model: row.model,
				content: errorMessage(row.error_information),
				status: "failure",
				...internalTimelineFields(row),
			});
			addedMessage = true;
		}

		if (!addedMessage) {
			requestItemIndices.push(this._items.length);
			this._items.push({
				id: `${row.request_id}:request`,
				request_id: row.request_id,
				role: "request",
				label: roleLabel("request"),
				timestamp: startTimestamp,
				model: row.model,
				content: `${row.call_type || "completion"} · 未记录会话正文`,
				status: row.status ?? row.metadata_status ?? undefined,
				...internalTimelineFields(row),
			});
		}
		// 只标记本次请求的一个可见事件。续接的标记来自已验证的结算归属，
		// 无需为定位可能在快照中间的 compaction 回读整个历史或再次展示其内容。
		if (row.session_kind === "source" || (row.session_kind === "continuation" && checkpointIndex === undefined)) {
			const target = row.session_kind === "source" ? this._items.length - 1 : requestItemStart;
			const item = this._items[target];
			if (item && target >= requestItemStart) {
				this._items[target] = { ...item, context_transition: row.session_kind };
			}
		}
		this._recordThinkingItems(messageItemStart);
		this._order.addSequence(requestItemIndices);
		// 本请求新产生的每个事件都归属同一结算分支；历史行没有该值，保持字段缺省。
		const lineageBranchId = typeof row.branch_id === "string" && row.branch_id.length > 0 ? row.branch_id : null;
		if (lineageBranchId !== null) {
			for (let index = requestItemStart; index < this._items.length; index += 1) {
				const item = this._items[index];
				if (item !== undefined) {
					this._items[index] = { ...item, lineage_branch_id: lineageBranchId };
				}
			}
		}
	}

	/**
	 * 记录本次请求新增条目里的 thinking 文本。
	 *
	 * 只在每条请求结束时扫描新增条目，避免累计历史每条消息都回头遍历全部事件。
	 * @param start - 本次请求开始前的条目数
	 */
	private _recordThinkingItems(start: number): void {
		for (let index = start; index < this._items.length; index += 1) {
			const text = thinkingTextOfItem(this._items[index]);
			if (!text) {
				continue;
			}
			const existing = this._thinkingItemIndices.get(text);
			if (existing) {
				this._thinkingItemIndices.set(text, [...existing, index]);
			} else {
				this._thinkingItemIndices.set(text, [index]);
			}
		}
	}

	private _recordHistoryItems(fingerprint: string, occurrence: number, firstItemIndex: number): readonly number[] {
		const indices = Array.from({ length: this._items.length - firstItemIndex }, (_unused, offset) => firstItemIndex + offset);
		let occurrences = this._historyItemIndices.get(fingerprint);
		if (!occurrences) {
			occurrences = new Map();
			this._historyItemIndices.set(fingerprint, occurrences);
		}
		occurrences.set(occurrence, indices);
		return indices;
	}

	/** Return accumulated events in conversation order and request-level totals. */
	public build(): SessionTimelineResponse {
		const startTime = this._startMs === null ? null : new Date(this._startMs).toISOString();
		const endTime = this._endMs === null ? null : new Date(this._endMs).toISOString();
		const data = attachInternalCalls(this._order.order(this._items), this._internalCalls);
		return {
			data: data,
			summary: {
				keys: Array.from(this._keys.values()),
				request_count: this._requestCount,
				event_count: data.length,
				total_spend: this._totalSpend,
				total_tokens: this._totalTokens,
				duration_seconds: this._startMs === null || this._endMs === null ? 0 : Math.max(0, (this._endMs - this._startMs) / 1000),
				start_time: startTime,
				end_time: endTime,
				filtered_request_count: this._filteredRequestCount,
				in_progress_request_count: this._inProgressRequestCount,
			},
		};
	}
}

/**
 * 按上下文分支装配会话时间线。
 *
 * `SessionTimelineBuilder` 负责一个连续消息序列内的去重与排序；当同一个 session 分组里
 * 出现多个 system 根时，把全部请求塞进一个 builder 会让两条上下文的请求内序号互相干扰。
 * 这个包装器先按 {@link sessionTimelineBranchIdentity} 分组，再分别构建，最后按“消息数最多
 * 的分支在前”合并。事件保留 `branch_id`，前端切换 Tab 时只过滤事件，不需要再请求。
 *
 * 内部能力调用先挂起，构建时归到父请求所在分支；父请求不在当前窗口时落入单分支兜底，
 * 仍保留审计事件，不会因分组改动丢失。
 */
export class SessionTimelineBranchBuilder {
	private readonly _branches = new Map<
		string,
		{
			readonly identity: { readonly id: string; readonly label: string; readonly preview?: string };
			readonly builder: SessionTimelineBuilder;
			messageCount: number;
		}
	>();
	private _branchByRequestId = new Map<string, string>();
	private _displayByLineage = new Map<string, string>();
	private _pendingInternalRows: SessionTimelineSourceRow[] = [];

	public constructor(private readonly _options: SessionTimelineBuilderOptions = {}) {}

	/**
	 * 把一条请求加入其 system 分支；内部调用先挂起，等父请求分支确定后再归档。
	 * @param row - 已落库或在途的请求行
	 */
	public add(row: SessionTimelineSourceRow): void {
		if (row.internal_call_type === "builtin_capability") {
			this._pendingInternalRows.push(row);
			return;
		}
		if (isSessionAuditRequest(row)) {
			this._addToBranch(row, { id: "auxiliary", label: "辅助请求" });
			return;
		}
		// 同一消息序列在压缩后可能重写 developer，优先沿用该序列已有的展示分组。
		const known = row.branch_id ? this._displayByLineage.get(row.branch_id) : undefined;
		const identity =
			(known && this._branches.get(known)?.identity) ||
			sessionTimelineBranchIdentity(row.request_payload, row.request_branch_system_key, row.request_branch_system_prompt);
		this._addToBranch(row, identity);
		if (row.branch_id) {
			this._displayByLineage.set(row.branch_id, identity.id);
		}
	}

	/**
	 * 复制分支集合与各分支的去重/排序状态，用于叠加进行中的请求。
	 */
	public fork(): SessionTimelineBranchBuilder {
		const fork = new SessionTimelineBranchBuilder(this._options);
		for (const [key, branch] of this._branches) {
			fork._branches.set(key, {
				identity: branch.identity,
				builder: branch.builder.fork(),
				messageCount: branch.messageCount,
			});
		}
		fork._branchByRequestId = new Map(this._branchByRequestId);
		fork._displayByLineage = new Map(this._displayByLineage);
		fork._pendingInternalRows = [...this._pendingInternalRows];
		return fork;
	}

	/** 构建所有分支，并把每个事件标上稳定的 branch_id。 */
	public build(): SessionTimelineResponse {
		this._flushPendingInternalRows();
		const built = [...this._branches.values()]
			.map((branch) => ({ ...branch, response: branch.builder.build() }))
			.filter((branch) => branch.response.data.length > 0)
			.sort((left, right) => {
				if (left.identity.id === "auxiliary" || right.identity.id === "auxiliary") {
					return Number(left.identity.id === "auxiliary") - Number(right.identity.id === "auxiliary");
				}
				if (right.messageCount !== left.messageCount) {
					return right.messageCount - left.messageCount;
				}
				if (right.response.data.length !== left.response.data.length) {
					return right.response.data.length - left.response.data.length;
				}
				return String(left.response.summary.start_time ?? "").localeCompare(String(right.response.summary.start_time ?? ""));
			});
		const data: SessionTimelineItem[] = built.flatMap((branch) =>
			branch.response.data.map((item) => (item.branch_id ? item : { ...item, branch_id: branch.identity.id })),
		);
		const keys = new Map<string, { alias: string | null; hash: string }>();
		let requestCount = 0,
			totalSpend = 0,
			totalTokens = 0,
			filteredRequestCount = 0,
			inProgressRequestCount = 0,
			startMs: number | null = null,
			endMs: number | null = null;
		for (const branch of built) {
			const summary = branch.response.summary;
			requestCount += summary.request_count;
			totalSpend += summary.total_spend;
			totalTokens += summary.total_tokens;
			filteredRequestCount += summary.filtered_request_count;
			inProgressRequestCount += summary.in_progress_request_count;
			for (const key of summary.keys) {
				keys.set(key.hash || `alias:${key.alias ?? ""}`, key);
			}
			const start = summary.start_time === null ? Number.NaN : Date.parse(summary.start_time);
			const end = summary.end_time === null ? Number.NaN : Date.parse(summary.end_time);
			if (Number.isFinite(start)) {
				startMs = startMs === null ? start : Math.min(startMs, start);
			}
			if (Number.isFinite(end)) {
				endMs = endMs === null ? end : Math.max(endMs, end);
			}
		}
		return {
			data: data,
			branches: built.map((branch) => ({
				id: branch.identity.id,
				label: branch.identity.label,
				...(branch.identity.preview ? { preview: branch.identity.preview } : {}),
				request_count: branch.response.summary.request_count,
				message_count: branch.messageCount,
				event_count: branch.response.data.length,
				start_time: branch.response.summary.start_time,
				end_time: branch.response.summary.end_time,
			})),
			summary: {
				keys: [...keys.values()],
				request_count: requestCount,
				event_count: data.length,
				total_spend: totalSpend,
				total_tokens: totalTokens,
				duration_seconds: startMs === null || endMs === null ? 0 : Math.max(0, (endMs - startMs) / 1000),
				start_time: startMs === null ? null : new Date(startMs).toISOString(),
				end_time: endMs === null ? null : new Date(endMs).toISOString(),
				filtered_request_count: filteredRequestCount,
				in_progress_request_count: inProgressRequestCount,
			},
		};
	}

	private _addToBranch(
		row: SessionTimelineSourceRow,
		identity: { readonly id: string; readonly label: string; readonly preview?: string },
	): void {
		let branch = this._branches.get(identity.id);
		if (!branch) {
			branch = { identity: identity, builder: new SessionTimelineBuilder(this._options), messageCount: 0 };
			this._branches.set(identity.id, branch);
		}
		const count = identity.id === "auxiliary" ? 0 : row.request_message_count;
		if (typeof count === "number" && Number.isSafeInteger(count) && count > branch.messageCount) {
			branch.messageCount = count;
		}
		branch.builder.add(row);
		this._branchByRequestId.set(row.request_id, identity.id);
	}

	/**
	 * 把审计阶段提前落库的内部调用补到父请求分支；没有父请求时归入默认分支。
	 */
	private _flushPendingInternalRows(): void {
		if (this._pendingInternalRows.length === 0) {
			return;
		}
		const rows = this._pendingInternalRows;
		this._pendingInternalRows = [];
		for (const row of rows) {
			const parentId = row.parent_request_id ? this._branchByRequestId.get(row.parent_request_id) : undefined;
			const identity = parentId ? this._branches.get(parentId)?.identity : { id: "default", label: "会话" };
			this._addToBranch(row, identity ?? { id: "default", label: "会话" });
		}
	}
}
