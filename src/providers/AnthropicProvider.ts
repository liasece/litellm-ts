import { normalizeAnthropicThinking } from "./compatibility/AnthropicThinkingCompatibility";
/**
 * Anthropic Provider
 *
 * Anthropic Messages API 的编排层：负责请求地址与鉴权头、接口方法，以及流式
 * 读取循环。OpenAI <-> Anthropic 的具体转换都在 ./anthropic/ 下的模块里，
 * 本类只按顺序调用它们。
 *
 * Python ref: litellm/llms/anthropic/chat/transformation.py
 */
import type { ProviderConfig, ProviderRequest } from "../types/provider";
import type { AnthropicSSEEvent } from "../types/anthropic";
import type { Message, ModelResponse, ModelResponseStream } from "../types/openai";
import { generateChatCompletionId } from "../types/openai";
import { cleanSurrogates } from "../core/utils/text";
import { DEFAULT_ANTHROPIC_CHAT_MAX_TOKENS, RESPONSE_FORMAT_TOOL_NAME } from "./anthropic/constants";
import { mapStopSequences, normalizeUserId, toAnthropicMessages } from "./anthropic/messages";
import { mapOpenAIContextManagementToAnthropic, mapResponseFormatToAnthropicOutputFormat } from "./anthropic/outputSchema";
import {
	isLongContextModel,
	mapReasoningEffort,
	normalizeReasoningEffortForModel,
	stripProviderPrefix,
	supportsExtendedReasoningEffort,
} from "./anthropic/reasoning";
import { transformResponse as transformAnthropicResponse } from "./anthropic/response";
import { parseAnthropicSSE } from "./anthropic/stream";
import { createJsonToolCall, mapToolChoice, mapTools, mapWebSearchTool } from "./anthropic/tools";
import type { AnthropicThinkingParam, StreamInternal, StreamState } from "./anthropic/types";

/**
 * 保留原有导出路径：调用方仍可从本文件取到 AnthropicThinkingParam。
 * eslint 禁止桶导出，所以用无 source 的本地类型再导出，而不是 re-export。
 */
export type { AnthropicThinkingParam };

/**
 * Anthropic Messages API 提供商
 *
 * 保留 ProviderConfig 的公开入口与流式读取循环；消息、工具、推理参数、
 * output_format、非流式响应与 SSE 解析各自在 ./anthropic/ 下成模块。
 */
export class AnthropicProvider implements ProviderConfig {
	private _apiBase: string;

	constructor(apiBase = "https://api.anthropic.com") {
		this._apiBase = apiBase;
	}

	// ========== Config ==========

	/**
	 * 获取 Anthropic API 所需的缓存控制请求头
	 */
	getCacheControlHeaders(): Record<string, string> {
		return { "anthropic-version": "2023-06-01" };
	}

	/**
	 * 是否支持流式响应
	 */
	supportsStreaming(): boolean {
		return true;
	}

	/**
	 * 获取 Anthropic 支持的所有请求参数列表
	 */
	getSupportedParams(): string[] {
		return [
			"stream",
			"stop",
			"temperature",
			"top_p",
			"max_tokens",
			"max_completion_tokens",
			"tools",
			"tool_choice",
			"extra_headers",
			"parallel_tool_calls",
			"stop_sequences",
			"response_format",
			"user",
			"web_search_options",
			"speed",
			"context_management",
			"cache_control",
			"api_key",
			"anthropic_version",
			"thinking",
			"reasoning_effort",
			"drop_params",
		];
	}

	// ========== Request: OpenAI -> Anthropic ==========

	/**
	 * @param model
	 * @param messages
	 * @param optionalParams
	 * @throws {Error} When effort='max' is used on non-Opus-4.6 models
	 */
	transformRequest(model: string, messages: Message[], optionalParams: Record<string, unknown>): ProviderRequest {
		const { system, anthropicMessages } = toAnthropicMessages(messages);
		const modifyParams = optionalParams.modify_params === true || optionalParams["modify_params"] === true;

		// Python LiteLLM 行为：optionalParams.api_base 优先于构造函数 _apiBase。
		// Router 传入的 deployment.litellm_params.api_base 会覆盖默认 base。
		const apiBaseRaw = optionalParams["api_base"];
		const apiBase = typeof apiBaseRaw === "string" && apiBaseRaw.length > 0 ? apiBaseRaw : this._apiBase;

		const providerModel = stripProviderPrefix(model);
		let body: Record<string, unknown> = {
			model: providerModel,
			messages: anthropicMessages,
		};

		// max_tokens: prefer max_completion_tokens, fallback max_tokens, fallback default
		const maxCompletionTokens = optionalParams.max_completion_tokens;
		const maxTokens = optionalParams.max_tokens;
		if (maxCompletionTokens !== undefined) {
			const v = maxCompletionTokens as number;
			body.max_tokens = typeof v === "number" ? Math.max(1, Math.round(v)) : Math.max(1, Math.round(Number(v)));
		} else if (maxTokens !== undefined) {
			const v = maxTokens as number;
			body.max_tokens = typeof v === "number" ? Math.max(1, Math.round(v)) : Math.max(1, Math.round(Number(v)));
		} else {
			body.max_tokens = DEFAULT_ANTHROPIC_CHAT_MAX_TOKENS;
		}

		if (system) {
			body.system = system;
		}

		// Auto-inject code_execution tool if messages contain container_upload
		const hasContainerUpload = (messages as unknown as Record<string, unknown>[]).some((m) => {
			const content = m.content;
			return Array.isArray(content) && content.some((c: Record<string, unknown>) => c.type === "container_upload");
		});
		if (hasContainerUpload) {
			const tools = (Array.isArray(optionalParams.tools) ? optionalParams.tools : []) as Record<string, unknown>[];
			const hasCodeExecution = tools.some(
				(t: Record<string, unknown>) => typeof t.type === "string" && (t.type as string).startsWith("code_execution"),
			);
			if (!hasCodeExecution) {
				tools.push({ type: "code_execution_20250522", name: "code_execution" });
				optionalParams.tools = tools;
			}
		}

		// tools
		if (optionalParams.tools) {
			body.tools = mapTools(optionalParams.tools);
		} else {
			// PY: Anthropic doesn't support tool calling without `tools=` param (transformation.py:1336-1350)
			// PY: check original messages for tool_calls blocks (has_tool_call_blocks), not already-converted anthropic messages
			const hasToolCallsInMessages = (messages as unknown as Record<string, unknown>[]).some(
				(m) => (m as Record<string, unknown>).tool_calls !== undefined,
			);
			if (hasToolCallsInMessages) {
				if (modifyParams) {
					body.tools = [
						{ name: "dummy_tool", description: "Auto-injected dummy tool", input_schema: { type: "object", properties: {} } },
					];
				} else {
					throw new Error(
						"Anthropic doesn't support tool calling without `tools=` param specified. Pass `tools=` param OR set `modify_params: true` to add dummy tool to the request.",
					);
				}
			}
		}

		// tool_choice + parallel_tool_calls
		if (optionalParams.tool_choice !== undefined || optionalParams.parallel_tool_calls !== undefined) {
			const tc = mapToolChoice(
				optionalParams.tool_choice as string | Record<string, unknown> | undefined,
				optionalParams.parallel_tool_calls as boolean | undefined,
			);
			if (tc) {
				body.tool_choice = tc;
			}
		}

		// thinking / reasoning_effort
		if (optionalParams.thinking) {
			body.thinking = optionalParams.thinking;
		} else if (optionalParams.reasoning_effort) {
			const configuredEffort = optionalParams.reasoning_effort as string;
			// 先做 effort 校验（PY: transformation.py:1436-1448），避免无效值走到 _mapReasoningEffort 抛 "Unmapped"
			if (!["low", "minimal", "medium", "high", "xhigh", "max", "none"].includes(configuredEffort)) {
				throw new Error(
					`Invalid effort value: ${configuredEffort}. Must be one of: 'low', 'minimal', 'medium', 'high', 'xhigh', 'max', 'none'`,
				);
			}
			const effortRaw = normalizeReasoningEffortForModel(configuredEffort, model);
			body.thinking = mapReasoningEffort(effortRaw, model);
			// 总是构造 output_config，让后面的 effort 校验生效
			// "none" 不应构造 output_config（PY: skip effort for "none"）
			if (effortRaw !== "none") {
				const effortMap: Record<string, string> = {
					low: "low",
					minimal: "low",
					medium: "medium",
					high: "high",
					xhigh: "xhigh",
					max: "max",
				};
				body.output_config = { effort: effortMap[effortRaw] ?? effortRaw };
			}
		}

		// Anthropic-compatible request-level effort signal. Individual models may support a
		// subset of xhigh/max; let the upstream model return that capability error.
		// passthrough params
		for (const key of ["temperature", "top_p", "stop_sequences", "stream"] as const) {
			if (optionalParams[key] !== undefined && body[key] === undefined) {
				body[key] = optionalParams[key];
			}
		}

		body = normalizeAnthropicThinking({ ...body, drop_params: optionalParams["drop_params"] }, model);
		if (body.output_config) {
			const oc = body.output_config as Record<string, unknown>;
			const effort = oc.effort as string | undefined;
			if (effort) {
				if (!["high", "medium", "low", "xhigh", "max"].includes(effort)) {
					throw new Error(`Invalid effort value: ${effort}. Must be one of: 'high', 'medium', 'low', 'xhigh', 'max'`);
				}
				if ((effort === "xhigh" || effort === "max") && !supportsExtendedReasoningEffort(model)) {
					throw new Error(`effort='${effort}' is only supported by compatible models. Got model: ${model}`);
				}
			}
		}

		// thinking validation: if modify_params is set and last assistant has tool_calls but no thinking_blocks, drop thinking param
		// Python: any_assistant_message_has_thinking_blocks check, guarded by litellm.modify_params (transformation.py:1359-1370)
		if (modifyParams && body.thinking && (body.tools || body.tool_choice)) {
			const lastAssistant = [...anthropicMessages].reverse().find((m) => m.role === "assistant") as
				| Record<string, unknown>
				| undefined;
			if (lastAssistant) {
				const content = lastAssistant.content as unknown[] | undefined;
				const hasToolCalls = content?.some((c) => (c as Record<string, unknown>).type === "tool_use");
				const hasThinking = content?.some((c) => {
					const t = (c as Record<string, unknown>).type as string | undefined;
					return t === "thinking" || t === "redacted_thinking";
				});
				if (hasToolCalls && !hasThinking) {
					const anyThinking = anthropicMessages.some((m) => {
						const c = (m as Record<string, unknown>).content as unknown[] | undefined;
						return c?.some((b) => {
							const t = (b as Record<string, unknown>).type as string | undefined;
							return t === "thinking" || t === "redacted_thinking";
						});
					});
					if (!anyThinking) {
						delete body.thinking;
					}
				}
			}
		}

		// web_search_options -> Anthropic hosted web_search tool
		if (optionalParams.web_search_options) {
			const webTool = mapWebSearchTool(optionalParams.web_search_options as Record<string, unknown>);
			const existingTools = (body.tools as unknown[]) ?? [];
			body.tools = [...existingTools, webTool];
		}

		// response_format
		if (optionalParams.response_format) {
			const rf = optionalParams.response_format as Record<string, unknown>;
			const nativeModels = [
				"sonnet-4.5",
				"sonnet-4-5",
				"opus-4.1",
				"opus-4-1",
				"opus-4.5",
				"opus-4-5",
				"opus-4.6",
				"opus-4-6",
				"sonnet-4.6",
				"sonnet-4-6",
				"sonnet_4.6",
				"sonnet_4_6",
			];
			if (nativeModels.some((m) => model.includes(m))) {
				const outputFormat = mapResponseFormatToAnthropicOutputFormat(rf);
				if (outputFormat) {
					body.output_format = outputFormat;
					body.json_mode = true;
				}
			} else if (rf.type === "text" || rf.type === "ignore") {
				// Python: ignore_response_format_types = ["text"] — 跳过，不做任何处理
			} else if (rf.type === "json_object" || rf.type === "json_schema") {
				const jsonTool = createJsonToolCall(rf);
				const existingTools = (body.tools as unknown[]) ?? [];
				body.tools = [...existingTools, jsonTool];
				const isThinkingEnabled = !!body.thinking;
				if (!isThinkingEnabled) {
					body.tool_choice = { type: "tool", name: RESPONSE_FORMAT_TOOL_NAME };
				}
				body.json_mode = true;
			}
		}

		// stop -> stop_sequences
		if (optionalParams.stop !== undefined) {
			const mapped = mapStopSequences(optionalParams.stop, !!optionalParams.drop_params);
			if (mapped !== undefined) {
				body.stop_sequences = mapped;
			}
		}

		// user_id normalization
		if (optionalParams.user !== undefined) {
			const normalizedUser = normalizeUserId(optionalParams.user);
			if (normalizedUser !== undefined) {
				body.metadata = { user_id: normalizedUser };
			}
		}

		// context_management — 必须在 betas 注入前完成（让 cmEdits 检测生效）
		if (optionalParams.context_management) {
			const cm = mapOpenAIContextManagementToAnthropic(optionalParams.context_management);
			if (cm !== null) {
				body.context_management = cm;
			}
		}

		const apiKey = optionalParams.api_key as string | undefined;
		const authToken = optionalParams.auth_token as string | undefined; // PY: ANTHROPIC_AUTH_TOKEN -> Bearer
		const anthropicVersion = (optionalParams.anthropic_version as string) ?? "2023-06-01";

		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"anthropic-version": anthropicVersion,
			"accept": "application/json",
		};

		const betas: string[] = [];

		// PY alignment: support both x-api-key and Authorization: Bearer (auth_token)
		// Auto-detect OAuth tokens (sk-ant-oat*) and switch auth method
		const effectiveApiKey = authToken ?? apiKey;
		if (effectiveApiKey) {
			if (effectiveApiKey.startsWith("sk-ant-oat")) {
				headers["Authorization"] = `Bearer ${effectiveApiKey}`;
				// PY: inject required OAuth headers (common_utils.py:68,77)
				headers["anthropic-dangerous-direct-browser-access"] = "true";
				betas.push("oauth-2025-04-20");
			} else {
				headers["x-api-key"] = effectiveApiKey;
			}
		}

		// inject anthropic-beta headers (matching Python update_headers_with_optional_anthropic_beta)
		const allTools = body.tools as unknown[] | undefined;
		if (body.output_format) {
			betas.push("structured-outputs-2025-09-25");
		}
		if (body.speed === "fast") {
			betas.push("fast-mode-2026-02-01");
		}
		// web_fetch tools → web-fetch-2025-09-10
		if (
			allTools?.some((t) => {
				const tp = (t as Record<string, unknown>).type as string;
				return tp === "web_fetch" || tp?.startsWith("web_fetch_");
			})
		) {
			betas.push("web-fetch-2025-09-10");
		}
		// memory tools → context-management-2025-06-27
		// DIFF-005: 对齐 PY test_anthropic_memory_tool_auto_adds_beta_header — type=memory_20250818
		// 工具自动注入 context-management-2025-06-27 beta header。
		// 现兼容三种识别方式：
		//   1. name === "memory" （native Anthropic 命名）
		//   2. type === "memory_20250818" （PY 测试用的字段）
		//   3. type 以 "memory_" 前缀开头（前向兼容未来版本 memory_*）
		if (
			allTools?.some((t) => {
				const tool = t as Record<string, unknown>;
				if (tool.name === "memory") {
					return true;
				}
				const tp = tool.type as string | undefined;
				if (typeof tp === "string" && (tp === "memory_20250818" || tp.startsWith("memory_"))) {
					return true;
				}
				return false;
			})
		) {
			if (!betas.includes("context-management-2025-06-27")) {
				betas.push("context-management-2025-06-27");
			}
		}
		// context_management compaction → compact-2026-01-12
		const cmEdits = (body.context_management as Record<string, unknown> | undefined)?.edits as
			| Array<Record<string, unknown>>
			| undefined;
		if (cmEdits?.some((e) => (e.type as string) === "compact_20260112")) {
			betas.push("compact-2026-01-12");
		} else if (body.context_management) {
			if (!betas.includes("context-management-2025-06-27")) {
				betas.push("context-management-2025-06-27");
			}
		}
		// PY: files-api beta — inject if messages contain "file" content blocks
		const hasFileBlocks = (body.messages as unknown[] | undefined)?.some((m: unknown) => {
			const msg = m as Record<string, unknown>;
			const content = msg.content as unknown[] | undefined;
			return Array.isArray(content) && content.some((c: unknown) => (c as Record<string, unknown>).type === "file");
		});
		if (hasFileBlocks) {
			if (!betas.includes("files-api-2025-04-14")) {
				betas.push("files-api-2025-04-14");
			}
			// PY: also inject code-execution-2025-05-22 when file blocks detected (common_utils.py:419-420)
			if (!betas.includes("code-execution-2025-05-22")) {
				betas.push("code-execution-2025-05-22");
			}
		}
		// PY: code-execution beta for different versions (transformation.py:436-437)
		if (allTools?.some((t) => (((t as Record<string, unknown>).type as string) ?? "").startsWith("code_execution"))) {
			const has20250825 = allTools.some((t) => (t as Record<string, unknown>).type === "code_execution_20250825");
			const has20250522 = allTools.some((t) => (t as Record<string, unknown>).type === "code_execution_20250522");
			const execBeta = has20250825
				? "code-execution-2025-08-25"
				: has20250522
					? "code-execution-2025-05-22"
					: "code-execution-2025-05-16";
			if (!betas.includes(execBeta)) {
				betas.push(execBeta);
			}
		}
		// PY: computer tool beta header — detect computer_ tool types and inject version-specific header (common_utils.py:329-344)
		const computerToolVersion = allTools?.find((t) => {
			const tt = (t as Record<string, unknown>).type as string;
			return tt && tt.startsWith("computer_");
		}) as Record<string, unknown> | undefined;
		if (computerToolVersion) {
			const tv = computerToolVersion.type as string;
			const compBeta = tv === "computer_20250124" ? "computer-use-2025-01-24" : "computer-use-2024-10-22";
			if (!betas.includes(compBeta)) {
				betas.push(compBeta);
			}
		}
		// PY: mcp-client beta
		if (
			allTools?.some((t) => {
				const tt = (t as Record<string, unknown>).type as string;
				return tt === "mcp_server" || tt === "mcp" || tt === "url" || tt === "mcp_client";
			})
		) {
			if (!betas.includes("mcp-client-2025-04-04")) {
				betas.push("mcp-client-2025-04-04");
			}
		}
		// PY: tool search, programmatic tool calling, and input_examples all use the same beta header (common_utils.py:424-427)
		// PY: programmatic_tool_calling_used check — tools with allowed_callers containing 'code_execution_20250825'
		const programmaticToolCallingUsed = allTools?.some((t) => {
			const tool = t as Record<string, unknown>;
			const callers = tool.allowed_callers as string[] | undefined;
			const fnCallers = (tool.function as Record<string, unknown> | undefined)?.allowed_callers as string[] | undefined;
			return callers?.includes("code_execution_20250825") || fnCallers?.includes("code_execution_20250825");
		});
		// PY: input_examples_used check — tools with input_examples non-empty list
		const inputExamplesUsed = allTools?.some((t) => {
			const tool = t as Record<string, unknown>;
			const ie = tool.input_examples as unknown[] | undefined;
			const fnIe = (tool.function as Record<string, unknown> | undefined)?.input_examples as unknown[] | undefined;
			return (
				(ie !== undefined && Array.isArray(ie) && ie.length > 0) || (fnIe !== undefined && Array.isArray(fnIe) && fnIe.length > 0)
			);
		});
		// PY: skills beta — inject for tool_search type
		const toolSearchTypeUsed = allTools?.some((t) => (t as Record<string, unknown>).type === "tool_search");
		if (toolSearchTypeUsed || programmaticToolCallingUsed || inputExamplesUsed) {
			if (!betas.includes("tool-search-2025-11-19")) {
				betas.push("tool-search-2025-11-19");
			}
		}
		// DIFF-ANTH-SKILL-01: 复杂的 skills-2025-10-02 触发条件，对齐 PY
		// `transformation.py:438-441` 的 `container_with_skills_used` 检测。
		// 触发条件：context_management.edits 包含 type === "compact_20260112" 的元素
		// AND 任意消息（含已转换的 body.messages 与原始 input messages）的
		// container.contents 内含 type === "file" 的元素。
		const cmEditsForSkills = (body.context_management as Record<string, unknown> | undefined)?.["edits"] as
			| Array<Record<string, unknown>>
			| undefined;
		const cmHasCompact = cmEditsForSkills?.some((e) => (e.type as string) === "compact_20260112") ?? false;
		const hasContainerFile = (msgs: unknown[] | undefined): boolean => {
			if (!Array.isArray(msgs)) {
				return false;
			}
			return msgs.some((m: unknown) => {
				const msg = m as Record<string, unknown>;
				const container = msg["container"] as Record<string, unknown> | undefined;
				const contents = container?.["contents"] as unknown[] | undefined;
				if (Array.isArray(contents) && contents.some((c: unknown) => (c as Record<string, unknown>)["type"] === "file")) {
					return true;
				}
				return false;
			});
		};
		const messagesWithContainerFile =
			hasContainerFile(body.messages as unknown[] | undefined) || hasContainerFile(messages as unknown[]);
		if (cmHasCompact && messagesWithContainerFile) {
			if (!betas.includes("skills-2025-10-02")) {
				betas.push("skills-2025-10-02");
			}
		}
		// PY: effort beta header for Claude 4.5+ models with reasoning
		if (body.output_config && (body.output_config as Record<string, unknown>).effort) {
			const isVertex = (optionalParams.custom_llm_provider as string) === "vertex_ai" || model.toLowerCase().includes("vertex");
			if (!isVertex) {
				betas.push("effort-2025-11-24");
			}
		}
		// DIFF-ANTH-03: 1M context model 自动注入 context-1m-2025-08-07 beta
		const contextWindow = (optionalParams as Record<string, unknown>)["context_window"] as number | undefined;
		if (isLongContextModel(model, contextWindow)) {
			if (!betas.includes("context-1m-2025-08-07")) {
				betas.push("context-1m-2025-08-07");
			}
		}

		// PY alignment: check for user-provided anthropic-beta in extra_headers and merge
		const userAnthropicBeta = (optionalParams.extra_headers as Record<string, string> | undefined)?.["anthropic-beta"];
		if (userAnthropicBeta) {
			for (const b of userAnthropicBeta.split(",").map((s) => s.trim())) {
				if (b && !betas.includes(b)) {
					betas.push(b);
				}
			}
		}

		if (betas.length > 0) {
			// PY: Vertex AI skips most beta headers (transformation.py:1282-1286, common_utils.py:462-469)
			const isVertex = (optionalParams.custom_llm_provider as string) === "vertex_ai" || model.toLowerCase().includes("vertex");
			if (!isVertex) {
				headers["anthropic-beta"] = betas.join(",");
			} else if (allTools?.some((t) => (((t as Record<string, unknown>).type as string) ?? "").startsWith("web_search"))) {
				// PY: Vertex requires web_search beta header for web search to work
				headers["anthropic-beta"] = "web-search-2025-03-05";
			}
		}

		// extra_headers — inject into HTTP headers, NOT body
		if (optionalParams.extra_headers) {
			const extra = optionalParams.extra_headers as Record<string, string>;
			for (const [k, v] of Object.entries(extra)) {
				if (k === "anthropic-beta") {
					continue; // already merged above
				}
				if (k.toLowerCase().startsWith("anthropic-") || k.toLowerCase().startsWith("x-")) {
					headers[k] = v;
				}
			}
		}

		// context_management 已在 betas 之前设置过 (transformRequest 顶部)
		// speed
		if (optionalParams.speed) {
			body.speed = optionalParams.speed;
		}

		// top-level cache_control
		if (optionalParams.cache_control) {
			body.cache_control = optionalParams.cache_control;
		}

		return {
			url: `${apiBase}/v1/messages`,
			method: "POST",
			headers: headers,
			body: body,
			model: model,
			stream: optionalParams.stream as boolean | undefined,
		};
	}

	// ========== Response: Anthropic -> OpenAI (non-streaming) ==========

	/**
	 * @param model
	 * @param rawResponse
	 * @param usage
	 */
	transformResponse(
		model: string,
		rawResponse: unknown,
		usage?: {
			prompt_tokens: number;
			completion_tokens: number;
			total_tokens: number;
		},
	): ModelResponse {
		return transformAnthropicResponse(model, rawResponse, usage);
	}

	// ========== Streaming ==========

	/**
	 * @param response
	 * @yields ModelResponseStream chunks
	 */
	async *streamResponse(response: Response): AsyncGenerator<ModelResponseStream> {
		const reader = response.body?.getReader();
		if (!reader) {
			return;
		}

		const decoder = new TextDecoder();
		let buffer = "";
		const state: StreamState = {
			// PY handler.py:522：流式起始即生成一个 "chatcmpl-<uuid>" response_id，
			// 全程复用（丢弃上游 message_start 的 msg_ 前缀 id）
			responseId: generateChatCompletionId(),
			responseModel: "",
			created: Math.floor(Date.now() / 1000),
			toolUseIndexOffset: 0,
			jsonFragments: {},
			stopReason: null,
			jsonMode: false,
			isResponseFormatTool: false,
			webSearchResults: [],
			compactionBlocks: [],
			toolResults: [],
			serverToolInputs: {},
			currentServerToolId: null,
			containerId: null,
			streamUsage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
		};

		let hasMessageDelta = false;
		let hadRealContent = false;

		try {
			streamLoop: while (true) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";

				let currentData = "";

				for (const line of lines) {
					const trimmed = line.trim();
					if (trimmed.startsWith("data: ")) {
						currentData = trimmed.slice(6);
					} else if (trimmed === "data: " || trimmed === "data:") {
						currentData = "";
					} else {
						continue;
					}

					if (!currentData) {
						continue;
					}

					try {
						// PY: handle accumulated JSON chunks for network fragmentation
						let parsed: Record<string, unknown> | undefined;
						let rawChunkYielded = false;
						try {
							parsed = JSON.parse(currentData) as Record<string, unknown>;
							state._accumulatedJson = undefined;
						} catch {
							state._accumulatedJson = (state._accumulatedJson ?? "") + currentData;
							try {
								parsed = JSON.parse(state._accumulatedJson) as Record<string, unknown>;
								state._accumulatedJson = undefined;
							} catch {
								// DIFF-ANTH-01: 对齐 PY llms/anthropic/chat/handler.py:1049-1058 —
								// SSE 解析失败时 yield raw chunk 而非 continue (静默丢失)。
								// 标记 raw: true 让下游知道这是兜底块。
								yield {
									id: state.responseId,
									object: "chat.completion.chunk",
									created: state.created,
									model: state.responseModel,
									choices: [{ index: 0, delta: { content: "" }, finish_reason: null }],

									provider_specific_fields: { raw: true, data: state._accumulatedJson },
								} as unknown as ModelResponseStream;
								rawChunkYielded = true;
							}
						}
						if (rawChunkYielded) {
							currentData = "";
							continue;
						}

						// DIFF-ANTH-01-NARROW: 显式窄化 parsed，避免 `parsed!` 重复访问。
						// 之前在 rawChunkYielded 短路后未做窄化就使用 `parsed!.type` 等 5 次，
						// 每次都被类型系统视为"非空"断言。
						if (!parsed) {
							continue;
						}
						const eventType = parsed.type as string | undefined;

						// Error events
						if (eventType === "error") {
							const error = parsed.error as Record<string, unknown> | undefined;
							throw new AnthropicError(
								(error?.message as string) ?? "Unknown Anthropic error",
								(error?.type as string) ?? "unknown",
							);
						}

						const sseEvent = parsed as AnthropicSSEEvent & Record<string, unknown>;
						for (const chunk of parseAnthropicSSE(sseEvent, state)) {
							if (chunk.id) {
								state.responseId = chunk.id;
							}
							if (chunk.model) {
								state.responseModel = chunk.model;
							}
							if (chunk.created) {
								state.created = chunk.created;
							}

							if (eventType === "content_block_start" || eventType === "content_block_delta") {
								hadRealContent = true;
							}
							if (eventType === "message_delta") {
								hasMessageDelta = true;
							}

							const { _toolUseIndexOffset, _isFinal, usage, ...clean } = chunk as StreamInternal;
							if (usage) {
								clean._usage = usage;
							}
							// Clean surrogates from delta content and reasoning_content
							if (clean.choices?.[0]?.delta) {
								const delta = clean.choices[0].delta;
								if (delta.content) {
									delta.content = cleanSurrogates(delta.content);
								}
								if (delta.reasoning_content) {
									delta.reasoning_content = cleanSurrogates(delta.reasoning_content);
								}
							}
							yield clean;
						}
						if (eventType === "message_stop") {
							break streamLoop;
						}
					} catch (e) {
						if (e instanceof AnthropicError) {
							throw e;
						}
					}

					currentData = "";
				}
			}

			// Defensive: synthesize message_delta if stream ended without it
			if (!hasMessageDelta && state.responseId && hadRealContent) {
				yield {
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [{ index: 0, delta: {}, finish_reason: state.stopReason ?? "stop" }],
				};
			}
		} finally {
			reader.releaseLock();
		}
	}

	/**
	 * 思考预算映射已拆到 anthropic/reasoning.ts。
	 *
	 * 测试直接以类型断言调用这个方法名，改测试不在本次拆分范围内，所以类上
	 * 留一层薄委托，实现仍只有 reasoning.ts 一份。
	 * @param reasoningEffort
	 * @param model
	 */
	private _mapReasoningEffort(reasoningEffort: string | undefined | null, model: string): AnthropicThinkingParam | undefined {
		return mapReasoningEffort(reasoningEffort, model);
	}

	/**
	 * PY: Convert Anthropic rate limit headers to OpenAI format + llm_provider_ prefix (common_utils.py:642-666, get_headers.py:42-56).
	 * @param response - Anthropic response with rate limit headers
	 */
	static convertRateLimitHeaders(response: Record<string, string>): Record<string, unknown> {
		const result: Record<string, unknown> = {};
		const headers = response as Record<string, string>;
		// Anthropic headers: request-id, anthropic-ratelimit-requests-limit,
		// anthropic-ratelimit-requests-remaining, anthropic-ratelimit-tokens-limit,
		// anthropic-ratelimit-tokens-remaining, anthropic-ratelimit-tokens-reset
		const mapping: Record<string, string> = {
			"x-ratelimit-limit-requests": "anthropic-ratelimit-requests-limit",
			"x-ratelimit-limit-tokens": "anthropic-ratelimit-tokens-limit",
			"x-ratelimit-remaining-requests": "anthropic-ratelimit-requests-remaining",
			"x-ratelimit-remaining-tokens": "anthropic-ratelimit-tokens-remaining",
			"x-ratelimit-reset-requests": "anthropic-ratelimit-requests-reset",
			"x-ratelimit-reset-tokens": "anthropic-ratelimit-tokens-reset",
		};
		for (const [openaiKey, anthropicKey] of Object.entries(mapping)) {
			const rawKey = anthropicKey.toLowerCase();
			const matchingKey = Object.keys(headers).find((k) => k.toLowerCase() === rawKey);
			if (matchingKey) {
				result[openaiKey] = headers[matchingKey];
			}
		}
		// PY: Forward all headers as llm_provider-{header} (get_headers.py:42-56)
		for (const [k, v] of Object.entries(headers)) {
			const llmKey = `llm_provider-${k}`;
			if (!(llmKey in result)) {
				result[llmKey] = v;
			}
		}
		return result;
	}
}

/**
 * Anthropic API 调用错误
 *
 * 包含错误类型标识，用于区分不同的 API 错误场景。
 */
export class AnthropicError extends Error {
	readonly type: string;

	constructor(message: string, type = "unknown") {
		super(message);
		this.name = "AnthropicError";
		this.type = type;
	}
}
