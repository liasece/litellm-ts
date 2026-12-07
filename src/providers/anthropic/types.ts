/**
 * Anthropic 协议结构
 *
 * 这些声明描述 Anthropic Messages 请求体与流事件的形状，被请求组装、工具映射、
 * SSE 解析、非流式响应映射共同引用。原先是 AnthropicProvider.ts 里的私有声明，
 * 拆分后放在这里作为唯一来源，避免各模块重复定义同一结构。
 */
import type { ModelResponseStream, Usage } from "../../types/openai";

/** 流式 chunk 的内部附加字段，Provider 消费后剥掉，不进入对外的 OpenAI chunk */
export type StreamInternal = ModelResponseStream & {
	/** 计算工具序号时要减去的 Anthropic content block 偏移 */
	_toolUseIndexOffset?: number;
	/** 该 chunk 是否表示流已结束 */
	_isFinal?: boolean;
	/** 该 chunk 携带的累计用量 */
	usage?: Usage;
	/** DIFF-ANTH-01: 流式 yield provider_specific_fields (citations_delta, raw chunk) */
	provider_specific_fields?: Record<string, unknown>;
};

/** 跨 SSE 事件累积的流式状态 */
export interface StreamState {
	/** 全程复用的 chatcmpl id，丢弃上游 msg_ 前缀 id */
	responseId: string;
	/** 上游返回的模型名，message_start 后才有值 */
	responseModel: string;
	/** chunk 的 created 时间戳（秒） */
	created: number;
	/** 首个 tool_use 的 content block 下标，用于把工具序号折算成从 0 开始 */
	toolUseIndexOffset: number;
	/** 按工具序号累积的 input_json_delta 片段 */
	jsonFragments: Record<number, string>;
	/** message_delta 给出的 Anthropic stop_reason */
	stopReason: string | null;
	/** 网络分片导致 JSON 解析失败时暂存的半截数据 */
	_accumulatedJson?: string;
	/** 当前请求是否处于 response_format 的 JSON 模式 */
	jsonMode: boolean;
	/** 当前 content block 是否是 response_format 生成的工具 */
	isResponseFormatTool: boolean;
	/** 已收到的 web_search / web_fetch 结果块 */
	webSearchResults: Record<string, unknown>[];
	/** 已收到的 compaction 块 */
	compactionBlocks: Record<string, unknown>[];
	/** 已收到的工具结果块（除 web 搜索与 tool_search 外） */
	toolResults: Record<string, unknown>[];
	/** server_tool_use 的输入，按 tool_use_id 索引，用于拼 code interpreter 结果 */
	serverToolInputs: Record<string, Record<string, unknown>>;
	/** 当前正在累积输入的 server tool id */
	currentServerToolId: string | null;
	/** message_delta 携带的容器 id */
	containerId: string | null;
	/** 跨事件累计的用量 */
	streamUsage: Usage;
}

/** OpenAI tool_choice / parallel_tool_calls 对应的 Anthropic 取值 */
export type AnthropicToolChoice =
	| {
			/** 固定为 "auto" */
			type: "auto";
			/** 是否禁止并行工具调用 */
			disable_parallel_tool_use?: boolean;
	  }
	| {
			/** 固定为 "any" */
			type: "any";
			/** 是否禁止并行工具调用 */
			disable_parallel_tool_use?: boolean;
	  }
	| {
			/** 固定为 "tool" */
			type: "tool";
			/** 指定调用的工具名 */
			name: string;
			/** 是否禁止并行工具调用 */
			disable_parallel_tool_use?: boolean;
	  }
	| {
			/** 固定为 "none" */
			type: "none";
	  };

/** response_format 对应的 Anthropic 原生结构化输出 */
export interface AnthropicOutputSchema {
	/** 固定为 "json_schema" */
	type: "json_schema";
	/** 已解析 $defs 并裁剪过的 JSON Schema */
	schema: Record<string, unknown>;
}

/** web_search_options 对应的 Anthropic hosted web_search 工具 */
export interface AnthropicWebSearchTool {
	/** 工具类型，带日期版本 */
	type: string;
	/** 工具名 */
	name: string;
	/** 用户位置，供搜索排序使用 */
	user_location?: Record<string, unknown>;
	/** 单次请求允许的最大搜索次数 */
	max_uses?: number;
}

/** Anthropic thinking 参数 */
export interface AnthropicThinkingParam {
	/** thinking 模式：enabled 或 adaptive */
	type: string;
	/** enabled 模式下的思考预算 */
	budget_tokens?: number;
}

/** Anthropic system 字段里的单个内容块 */
export interface AnthropicSystemMessageContent {
	/** 内容块类型 */
	type: string;
	/** 文本内容 */
	text: string;
	/** 缓存控制标记 */
	cache_control?: Record<string, unknown>;
}
