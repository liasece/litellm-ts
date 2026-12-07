/**
 * 内建能力（识图、生图、联网）在 Responses 协议下的调用适配。
 *
 * 能力循环按 chat 形态推进工具调用，但支持原生 Responses 的上游要收到原生请求体、也要用原生
 * 协议读增量。这里把两侧接起来：原生请求体重建、流式/非流式调用选择，以及私有 worker 的
 * 直接调用入口。
 */

import type { Message } from "../../types/openai";
import { ROUTER_CALL_TYPE_PARAM, ROUTER_RESPONSES_BODY_PARAM, type Router as LiteLLMRouter } from "../../router/Router";
import { buildPreservedNativeResponsesInput } from "./requestConversion";
import { mapNativeResponsesToChatCompletion } from "./responseConversion";
import { chatToolsToPrivateResponsesTools } from "./toolRegistry";
import type { NativeCapabilityWindow, ResponsesCreateRequest, ResponsesToolRegistry } from "./types";

/**
 * 构造原生 Responses 能力调用。stream=false 用于 worker 与兼容回退；stream=true 用于主模型轮流式。
 * @param litellmRouter - 执行底层调用的 Router
 * @param requestBody - 客户端原始 Responses 请求体
 * @param originalMessages - 客户端原始消息，用于计算能力循环追加消息的偏移
 * @param toolRegistry - 工具名在 chat 与 Responses 协议间的映射表
 * @param streaming - 是否以流式方式发起
 */
export function createNativeCapabilityCaller(
	litellmRouter: LiteLLMRouter,
	requestBody: ResponsesCreateRequest,
	originalMessages: Array<Record<string, unknown>>,
	toolRegistry: ResponsesToolRegistry,
	streaming: boolean,
): (model: string, messages: Message[], optionalParams: Record<string, unknown>) => Promise<Record<string, unknown>> {
	let window: NativeCapabilityWindow | undefined;
	return async (model, messages, optionalParams) => {
		window ??= { headCount: Math.max(0, messages.length - originalMessages.length) };
		const nativeBody = buildNativeResponsesCapabilityBody(
			requestBody,
			messages as unknown as Array<Record<string, unknown>>,
			originalMessages,
			window,
			optionalParams,
			toolRegistry,
		);
		nativeBody["stream"] = streaming;
		const nativeParams: Record<string, unknown> = {
			...optionalParams,
			stream: streaming,
			[ROUTER_CALL_TYPE_PARAM]: "responses",
			[ROUTER_RESPONSES_BODY_PARAM]: nativeBody,
		};
		delete nativeParams["tools"];
		delete nativeParams["parallel_tool_calls"];
		return await litellmRouter.completion(model, messages as never, nativeParams);
	};
}

/**
 * 构造非流式原生能力调用：每轮用原生请求体发往上游，结果压回 chat completion。
 *
 * 能力循环内部按 chat 形态处理工具调用，因此这里在返回前转换一次，让循环无需感知上游协议。
 * @param litellmRouter - 执行底层调用的 Router
 * @param requestBody - 客户端原始 Responses 请求体
 * @param originalMessages - 客户端原始消息，用于计算能力循环追加消息的偏移
 * @param toolRegistry - 工具名映射表
 * @returns 与能力循环接口兼容的 completion 函数
 */
export function createNativeResponsesCapabilityCompletion(
	litellmRouter: LiteLLMRouter,
	requestBody: ResponsesCreateRequest,
	originalMessages: Array<Record<string, unknown>>,
	toolRegistry: ResponsesToolRegistry,
): (model: string, messages: Message[], optionalParams: Record<string, unknown>) => Promise<Record<string, unknown>> {
	const call = createNativeCapabilityCaller(litellmRouter, requestBody, originalMessages, toolRegistry, false);
	return async (model, messages, optionalParams) => {
		const result = await call(model, messages, optionalParams);
		return result["_responseProtocol"] === "responses" ? mapNativeResponsesToChatCompletion(result, toolRegistry) : result;
	};
}

/**
 * 私有工具 worker（识图、网页执行）的调用入口。
 *
 * worker 只应看到自己构造的消息；复用主模型轮的 native completion 会把父对话和公共工具
 * 带进子请求，还会覆盖掉 worker 真正的问题与图片。主模型轮继续使用原生 Responses 重建。
 * @param litellmRouter - 执行底层调用的 Router
 */
export function createPlainWorkerCompletion(
	litellmRouter: LiteLLMRouter,
): (model: string, messages: Message[], optionalParams: Record<string, unknown>) => Promise<Record<string, unknown>> {
	return (workerModel, workerMessages, workerParams) => litellmRouter.completion(workerModel, workerMessages as never, workerParams);
}

/**
 * @param requestBody - 客户端原始 Responses 请求体
 * @param messages - 能力循环当前的 chat 消息
 * @param originalMessages - 客户端原始消息
 * @param window - 能力注入相对客户端消息的位置
 * @param optionalParams - 本轮可选参数
 * @param toolRegistry - 工具名映射表
 */
function buildNativeResponsesCapabilityBody(
	requestBody: ResponsesCreateRequest,
	messages: Array<Record<string, unknown>>,
	originalMessages: Array<Record<string, unknown>>,
	window: NativeCapabilityWindow,
	optionalParams: Record<string, unknown>,
	toolRegistry: ResponsesToolRegistry,
): Record<string, unknown> {
	const body = structuredClone(requestBody) as Record<string, unknown>;
	body["input"] = buildPreservedNativeResponsesInput(requestBody, messages, originalMessages, window, toolRegistry);
	body["stream"] = false;
	body["parallel_tool_calls"] = false;
	const privateTools = chatToolsToPrivateResponsesTools(optionalParams["tools"]);
	if (privateTools.length > 0) {
		body["tools"] = [...toolRegistry.responsesTools.map((tool) => structuredClone(tool)), ...privateTools];
	}
	return body;
}
