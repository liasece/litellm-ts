/**
 * Responses 协议在网关内部使用的结构定义。
 *
 * 这些声明原本长在 `ResponsesApiEndpoints.ts` 顶部：请求 item、工具注册表、对外响应对象、
 * 流式状态与单次请求上下文。拆分后请求转换、响应转换、能力调用、流式映射和中转模块都要
 * 引用同一份定义，集中在这里才能保证各模块说的是同一个协议，也让端点文件只剩路由与编排。
 */

import type { Request, Response } from "express";
import type { ImageCompletionHistory } from "../../capabilities/ImageCompletionHistory";
import type { VisionImageStore } from "../../capabilities/VisionImageStore";
import type { DrizzleDb } from "../../core/db/Database";
import type { ModelResolutionTraceCollector } from "../../router/ModelResolutionTrace";
import type { Router as LiteLLMRouter } from "../../router/Router";
import type { ToolCall, Usage } from "../../types/openai";
import type { SpendSession } from "../../usecases/spend/SpendUseCase";

/**
 * Responses 输入/输出内容片段。
 *
 * 联合里的 `Record<string, unknown>` 分支承接上游新增而本网关尚未建模的片段类型，使未知
 * 结构可以原样透传而不是被丢弃。
 */
export type ResponsesContentPart =
	| { type: "input_text" | "output_text" | "text"; text: string }
	| { type: "input_image"; image_url?: string; file_id?: string; detail?: string }
	| Record<string, unknown>;

/** Responses 的一条 message item。 */
export interface ResponsesMessageItem extends Record<string, unknown> {
	/** 消息类型；省略时按 message 处理。 */
	type?: "message";
	/** 消息角色（user、assistant、developer 等）。 */
	role: string;
	/** 纯文本内容，或内容片段数组。 */
	content: string | ResponsesContentPart[];
}

/** Responses 的一条函数调用 item。 */
export interface ResponsesFunctionCallItem extends Record<string, unknown> {
	/** 固定为 function_call。 */
	type: "function_call";
	/** 上游给出的调用 ID，工具结果按它回填。 */
	call_id?: string;
	/** item 自身 ID，来源与 call_id 无关。 */
	id?: string;
	/** 函数名；命名空间工具在这里是去掉命名空间前缀的裸名。 */
	name: string;
	/** 函数所属命名空间；只有命名空间工具带这个字段。 */
	namespace?: string;
	/** JSON 编码的调用参数。 */
	arguments: string;
}

/** Responses 的一条函数调用结果 item。 */
export interface ResponsesFunctionCallOutputItem extends Record<string, unknown> {
	/** 固定为 function_call_output。 */
	type: "function_call_output";
	/** 被回填结果的函数调用 ID。 */
	call_id: string;
	/** 工具输出；可能是字符串、结构化对象或图片引用。 */
	output: unknown;
}

/** Responses 的 custom 自由文本工具调用 item。 */
export interface ResponsesCustomToolCallItem extends Record<string, unknown> {
	/** 固定为 custom_tool_call。 */
	type: "custom_tool_call";
	/** 调用 ID。 */
	call_id: string;
	/** 工具名；命名空间工具里是裸名。 */
	name: string;
	/** 工具所属 namespace；顶层工具没有。 */
	namespace?: string;
	/** 完整的自由文本输入。 */
	input: string;
}

/** Responses 的 custom 工具调用结果 item。 */
export interface ResponsesCustomToolCallOutputItem extends Record<string, unknown> {
	/** 固定为 custom_tool_call_output。 */
	type: "custom_tool_call_output";
	/** 被回填结果的调用 ID。 */
	call_id: string;
	/** 工具输出。 */
	output: unknown;
}

/** Responses 的思考 item，内容字段随上游而异，因此只固定 type。 */
export interface ResponsesReasoningItem {
	/** 固定为 reasoning。 */
	type: "reasoning";
	[key: string]: unknown;
}

/**
 * Responses 的输入 item。
 *
 * 末尾的 `Record<string, unknown>` 分支让上游新增的 item 类型可以透传，代价是消费方必须
 * 自己判断 type。
 */
export type ResponsesInputItem =
	| ResponsesMessageItem
	| ResponsesFunctionCallItem
	| ResponsesFunctionCallOutputItem
	| ResponsesCustomToolCallItem
	| ResponsesCustomToolCallOutputItem
	| ResponsesReasoningItem
	| ResponsesAdditionalToolsItem
	| Record<string, unknown>;

/** Responses 的函数工具声明。 */
export interface ResponsesFunctionTool {
	/** 固定为 function。 */
	type: "function";
	/** 工具名；命名空间工具里是命名空间内的裸名。 */
	name: string;
	/** 工具说明；命名空间工具会把它与命名空间说明拼接。 */
	description?: string;
	/** JSON Schema 形式的参数定义。 */
	parameters?: Record<string, unknown>;
	/** 是否要求上游严格按 schema 生成参数。 */
	strict?: boolean;
}

/** Responses 的 custom 自由文本工具声明，在 Chat 侧需要包装成带 input 参数的 function。 */
export interface ResponsesCustomTool {
	/** 固定为 custom。 */
	type: "custom";
	/** 工具名，命名空间内为裸名。 */
	name: string;
	/** 工具说明。 */
	description?: string;
	/** custom 输入约束；text 或带 syntax/definition 的 grammar。 */
	format?: Record<string, unknown>;
	/** 其余字段原样保留。 */
	[key: string]: unknown;
}

/** Responses 的命名空间工具声明，内部函数在 chat 侧会被加上命名空间前缀。 */
export interface ResponsesNamespaceTool {
	/** 固定为 namespace。 */
	type: "namespace";
	/** 命名空间名，拼接后成为 chat 函数名的前缀。 */
	name: string;
	/** 命名空间说明，会并入其下每个函数的 description。 */
	description?: string;
	/** 命名空间内的函数或 custom 工具。 */
	tools: Array<ResponsesFunctionTool | ResponsesCustomTool | Record<string, unknown>>;
}

/** Responses 请求里的一项工具声明。 */
export type ResponsesTool = ResponsesFunctionTool | ResponsesCustomTool | ResponsesNamespaceTool | Record<string, unknown>;

/**
 * Responses Lite 的工具声明输入项。
 *
 * 客户端把这份声明放进 input 而不是顶层 tools；它只扩充工具清单，不是一条对话消息。
 * 顶层 tools 缺省时，工具是否可用完全取决于这些条目。
 */
export interface ResponsesAdditionalToolsItem {
	/** 输入项类型。 */
	type: "additional_tools";
	/** 该条目携带的工具声明。 */
	tools: ResponsesTool[];
	/** id / role 等上游附带字段不影响条目语义。 */
	[key: string]: unknown;
}

/** 一次 Responses 请求收集到的工具声明。 */
export interface ResponsesToolDeclarations {
	/** 顶层 tools 的原始声明；原生 Responses 请求体只回写这一份。 */
	topLevel: ResponsesTool[];
	/** 合并顶层与 additional_tools 后的有效清单，chat 转换与名称映射按它建立。 */
	effective: ResponsesTool[];
	/** 请求是否带了 tools 字段（空数组也算）或 additional_tools；决定 chat 参数里是否下发 tools。 */
	hasTools: boolean;
}

/** Responses create 请求体。 */
export interface ResponsesCreateRequest {
	/** 请求的模型名（模型组名）。 */
	model?: string;
	/** 对话输入：单段文本，或 Responses item 数组。 */
	input?: string | ResponsesInputItem[];
	/** 系统级指令，转换成 chat 的 developer 消息。 */
	instructions?: string;
	/** 客户端声明的工具。 */
	tools?: ResponsesTool[];
	/** 是否走 SSE 流式返回。 */
	stream?: boolean;
	/** 其余字段按原样透传给上游。 */
	[key: string]: unknown;
}

/** 工具名在 Responses 协议下的二元身份。 */
export interface ResponsesToolName {
	/** Responses 侧的原始工具名。 */
	name: string;
	/** 原始工具所属命名空间；顶层工具没有这个字段。 */
	namespace?: string;
	/** 是否由 custom 工具折成 Chat function。 */
	custom?: boolean;
}

/**
 * 一次请求的工具名映射表。
 *
 * chat 与 Responses 两套协议对函数名的约束不同（chat 有长度与字符集限制、命名空间要压平），
 * 因此转换时保留双向映射，避免按字符串规则反推原始名称。
 */
export interface ResponsesToolRegistry {
	/** 转成 chat 形态的工具声明，随上游请求下发。 */
	chatTools: Record<string, unknown>[];
	/** 客户端原始的 Responses 工具声明，回写响应时使用。 */
	responsesTools: Record<string, unknown>[];
	/** 请求是否声明了工具（顶层 tools 或 additional_tools）；决定 chat 参数是否下发 tools。 */
	declaresTools: boolean;
	/** 把 Responses 工具名映射成 chat 侧函数名。 */
	toChatName(name: string, namespace?: string): string;
	/** 把 chat 侧函数名还原成 Responses 工具名。 */
	fromChatName(name: string): ResponsesToolName;
}

/** 网关内部流转的 chat 消息。 */
export interface ChatMessage {
	/** 消息角色。 */
	role: string;
	/** 消息内容，形态由角色决定。 */
	content: unknown;
	/** 非流式工具调用列表。 */
	tool_calls?: ToolCall[];
	/** 工具结果消息对应的调用 ID。 */
	tool_call_id?: string;
}

/** 对外 Responses 响应里的 usage。 */
export interface ResponseUsage {
	/** 输入 token 数。 */
	input_tokens: number;
	/** 输入 token 明细；只保留缓存命中数。 */
	input_tokens_details: { cached_tokens: number };
	/** 输出 token 数。 */
	output_tokens: number;
	/** 输出 token 明细；只保留推理 token 数。 */
	output_tokens_details: { reasoning_tokens: number };
	/** 总 token 数；上游未给出时由输入加输出推算。 */
	total_tokens: number;
}

/** 对外响应里的错误对象。 */
export interface ResponseError {
	/** 机器可读的错误码。 */
	code: string;
	/** 人类可读的错误说明。 */
	message: string;
}

/** 对外响应 output 数组里的一项。 */
export interface ResponseOutputItem extends Record<string, unknown> {
	/** item ID，通常以响应 ID 为前缀。 */
	id: string;
	/** item 类型，决定客户端如何渲染。 */
	type: "reasoning" | "message" | "function_call" | "custom_tool_call" | "image_generation_call";
}

/** 非流式路径最终返回给客户端的 Responses 对象。 */
export interface StandardResponseObject extends Record<string, unknown> {
	/** 响应 ID。 */
	id: string;
	/** 固定为 response。 */
	object: "response";
	/** 创建时间（Unix 秒）。 */
	created_at: number;
	/** 完成时间（Unix 秒）；未完成时为 null。 */
	completed_at: number | null;
	/** 响应终态。 */
	status: "in_progress" | "completed" | "incomplete" | "failed";
	/** 失败原因；成功时为 null。 */
	error: ResponseError | null;
	/** 未完成的具体原因；完成时为 null。 */
	incomplete_details: Record<string, unknown> | null;
	/** 请求携带的系统指令。 */
	instructions: string | null;
	/** 实际作答的模型名。 */
	model: string;
	/** 输出 item 列表。 */
	output: ResponseOutputItem[];
	/** token 用量；上游未给出时为 null。 */
	usage: ResponseUsage | null;
}

/** 流式期间单个函数调用的累计状态。 */
export interface StreamToolState {
	/** 调用 ID。 */
	id: string;
	/** 已累计的 chat 侧函数名。 */
	name: string;
	/** 已累计的参数 JSON 片段。 */
	arguments: string;
	/** 下发时使用的 output item ID。 */
	itemId: string;
	/** 该 item 在 output 数组中的下标。 */
	outputIndex: number;
	/** 是否由 custom 工具折成 Chat function。 */
	custom?: boolean;
}

/** 一条流式 Responses 响应的构建状态。 */
export interface ResponsesStreamState {
	/** 响应 ID，同时作为 output item ID 的前缀。 */
	responseId: string;
	/** 创建时间（Unix 秒）。 */
	createdAt: number;
	/** 响应对象上报告的模型名。 */
	model: string;
	/** 请求携带的系统指令。 */
	instructions: string | null;
	/** 已下发的输出 item。 */
	output: ResponseOutputItem[];
	/** 已打开的 message item；没有可见内容时为 undefined。 */
	messageItem?: ResponseOutputItem;
	/** 已打开的思考 item；没有可见思考时为 undefined。 */
	reasoningItem?: ResponseOutputItem;
	/** 按上游 index 索引的函数调用累计状态。 */
	tools: Map<number, StreamToolState>;
	/** 已累计的正文。 */
	text: string;
	/** 已累计的拒答文本。 */
	refusal: string;
	/** 已累计的思考文本。 */
	reasoning: string;
	/** 下一个可用的 content part 下标。 */
	nextContentIndex: number;
	/** 正文 part 的 content_index。 */
	textContentIndex?: number;
	/** 拒答 part 的 content_index。 */
	refusalContentIndex?: number;
	/** 最近一次采纳的上游用量。 */
	usage?: Usage;
	/** 上游给出的结束原因。 */
	finishReason?: string;
	/** 已下发事件的序号，逐条自增。 */
	sequence: number;
	/** 是否已下发终态事件；置位后不再写任何事件。 */
	terminalSent: boolean;
	/** 本次请求的工具名映射表。 */
	toolRegistry: ResponsesToolRegistry;
	/** 成功解释的 chunk 数，用于区分「整条流都不可读」与「流中夹了坏帧」。 */
	readableFrames: number;
	/** 被判定为不可读而跳过的 chunk 数。 */
	unreadableFrames: number;
	/**
	 * 是否已把响应对象的模型归属锁定为客户端请求的模型名。
	 *
	 * 能力循环会先后调用主模型与多个 worker（识图、生图、联网），它们各自可能被路由到不同
	 * 部署。若仍按上游 chunk 逐帧覆盖，失败日志会记下一个既不是客户端请求模型、也不是实际
	 * 计费模型的内部 worker 名字（生产请求 c07e7787 记成了 MiniMax-M3.1-Flash，而这次请求
	 * 实际打的是 deepseek-v4-flash）。
	 */
	pinnedToRequestModel?: boolean;
}

/** 流式一次性请求的处理上下文，由端点装配后交给中转模块。 */
export interface ResponsesStreamContext {
	/** Private projection for upstream calls only. */
	upstreamBody: ResponsesCreateRequest;
	/** Per-request authenticated completion repository. */
	imageHistory?: ImageCompletionHistory;
	/** 执行底层调用的 Router。 */
	litellmRouter: LiteLLMRouter;
	/** 客户端请求的模型名。 */
	model: string;
	/** 转换成 chat 形态的对话消息。 */
	messages: ChatMessage[];
	/** 随上游调用下发的可选参数。 */
	optionalParams: Record<string, unknown>;
	/** 客户端原始 Responses 请求体。 */
	requestBody: ResponsesCreateRequest;
	/** 客户端请求对象。 */
	req: Request;
	/** 下游响应对象。 */
	res: Response;
	/** 路由数据库句柄；未注入时为 undefined。 */
	db: DrizzleDb | undefined;
	/** 本次请求的 requestId；记账会话缺省时为 undefined。 */
	requestId: string | undefined;
	/** 本次请求的记账会话；db 或 auth 缺省时为 undefined，端点据此跳过记账。 */
	spend: SpendSession | undefined;
	/** 请求作用域的图片存储，能力循环回放历史图片时使用。 */
	visionImageStore: VisionImageStore;
	/** 本次请求的工具名映射表。 */
	toolRegistry: ResponsesToolRegistry;
	/**
	 * 本次请求已发布的路由解析轨迹。
	 *
	 * 端点创建并发布之后交给中转模块，让普通链路的上游调用与端点共用同一个收集器：
	 * 收集器是引用语义，Router 每次推进解析都会往里写，在途日志因此能在请求发出之前
	 * 就补写到实际执行模型。字段可选，缺少时中转模块自建一个本地收集器。
	 */
	modelResolutionTrace?: ModelResolutionTraceCollector;
}

/**
 * 能力层相对客户端消息插入的位置。
 *
 * 与 capability 模块放在一起会让 `requestConversion` 反向依赖 `capability`，而后者又要用
 * 前者的输入重建函数，形成循环导入；这个纯结构放在共享类型里两边都能用。
 */
export interface NativeCapabilityWindow {
	/** 客户端消息之前的注入条数。 */
	readonly headCount: number;
}
