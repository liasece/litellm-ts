/**
 * Responses API 端点。
 *
 * POST create 委托统一 Router/fallback；retrieve/delete 依赖持久化存储，当前显式返回 501。
 * 拆分后这里只保留路由注册、请求装配与 create handler 的编排：协议转换在 `./responses/types`、
 * `requestConversion`、`responseConversion`，工具名映射在 `toolRegistry`，内建能力适配在
 * `capability`，流式事件与中转在 `streamMapping`、`streamRelay`，记账在 `spend`。
 */

import type { Request, Response, Router } from "express";
import { ApiError } from "../core/api/ApiError";
import { requestArrivalTime } from "../core/api/RequestArrival";
import { registerRoute } from "../core/api/registerRoute";
import type { DrizzleDb } from "../core/db/Database";
import { calculateAndSetCost, injectResponseCostHeader } from "../spend/log/SpendCost";
import { markFirstContentFrame } from "../spend/FirstContentFrame";
import { getResultModelResolutionMetadata } from "../router/ModelResolutionTrace";
import { ROUTER_CALL_TYPE_PARAM, ROUTER_RESPONSES_BODY_PARAM, type Router as LiteLLMRouter } from "../router/Router";
import { getUpstreamLogContext } from "../router/UpstreamLogContext";
import type { DeploymentSpendInfo } from "../types/spendInfo";
import type { ModelResponse } from "../types/openai";
import { CallType, SpendLogStatus } from "../types/spend";
import { SpendUseCase } from "../usecases/spend/SpendUseCase";
import { createPublishedModelResolutionTrace } from "../router/UpstreamExchange";
import { canAuthAccessModel, runCommonChecks } from "../auth/AuthChecks";
import { countInputTokens } from "../core/utils/inputTokens";
import { createImageCompletionHistory } from "../capabilities/ImageCompletionHistory";
import {
	createImageGenerationCapabilityAuditHook,
	createVisionCapabilityAuditHook,
	createWebCapabilityAuditHook,
} from "../capabilities/BuiltinCapabilityAudit";
import { prepareOpenAIImageGenerationRequest } from "../capabilities/ImageGenerationCapability";
import { prepareOpenAIVisionRequest } from "../capabilities/VisionCapability";
import { createVisionImageStore } from "../capabilities/VisionImageStore";
import { prepareOpenAIWebRequest } from "../capabilities/WebCapability";
import { runOpenAIBuiltinCapabilityAgentLoop } from "../capabilities/BuiltinCapabilityRunner";
import { isRecord } from "../core/stream/NativeResponsesAccumulator";
import { resolveCodingClientModel } from "./CodingClientModels";
import { projectHistoricalResponseImages } from "./ResponsesImageHistory";
import { createNativeResponsesCapabilityCompletion, createPlainWorkerCompletion, prepareResponsesTools } from "./responses/capability";
import { buildNativeResponsesClientObject, mapChatCompletionToResponse } from "./responses/responseConversion";
import { buildNativeResponsesRequestBody, buildResponsesMessages, buildResponsesOptionalParams } from "./responses/requestConversion";
import { commitResponsesSpend } from "./responses/spend";
import { copyBuiltinBookkeeping, copyProviderHeaders } from "./responses/streamMapping";
import { handleResponsesStream } from "./responses/streamRelay";
import { buildResponsesToolRegistry } from "./responses/toolRegistry";
import type { ResponsesCreateRequest } from "./responses/types";

/** `/codex-api/v1` 等入口按与 `/v1/responses` 相同的处理器工作；只有路径与模型解析不同。 */
export interface ResponsesApiRouteOptions {
	/** 非空时只注册该前缀下的 /responses 路由（供 Codex API 入口使用）。 */
	readonly basePath?: string;
	/** 请求模型到实际路由模型的转换；缺省原样使用请求模型。 */
	readonly resolveModel?: (model: string, request: Request) => string | Promise<string>;
}

/**
 * 注册 Responses API 路由。
 * @param router
 * @param litellmRouter
 * @param db
 * @param options - 入口路径与模型解析覆盖
 */
export function registerResponsesApiRoutes(
	router: Router,
	litellmRouter?: LiteLLMRouter,
	db?: DrizzleDb,
	options: ResponsesApiRouteOptions = {},
): void {
	const resolveModel = async (req: Request, model: string): Promise<string> => {
		return options.resolveModel ? await options.resolveModel(model, req) : model;
	};
	const createHandler = createResponsesHandler(litellmRouter, db, resolveModel);
	const prefixed = options.basePath !== undefined;
	const inputTokenPaths = prefixed
		? [`${options.basePath}/responses/input_tokens`]
		: ["/v1/responses/input_tokens", "/responses/input_tokens", "/openai/v1/responses/input_tokens"];
	for (const path of inputTokenPaths) {
		registerRoute(router, { method: "post", path: path }, async (req) => {
			const body = req.body as ResponsesCreateRequest;
			if (!body?.model || typeof body.model !== "string") {
				throw ApiError.badRequest("Missing required parameter: 'model'.");
			}
			if (body.input === undefined || body.input === "" || (Array.isArray(body.input) && body.input.length === 0)) {
				throw ApiError.badRequest("Missing required parameter: 'input'.");
			}
			if (body.previous_response_id || body["conversation"] || body["prompt"]) {
				throw ApiError.badRequest("Stored Responses context is not supported for token counting.");
			}
			const requestedModel = body.model;
			if (req.auth && !canAuthAccessModel(req.auth, requestedModel)) {
				throw ApiError.forbidden("API key cannot access this model");
			}
			const model = await resolveModel(req, requestedModel);
			const prepared = await prepareResponsesTools(litellmRouter, model, body);
			const registry = buildResponsesToolRegistry(prepared.declarations);
			const { body: upstream } = await restoreResponsesInput(db, req, prepared.body);
			const messages = buildResponsesMessages(
				upstream.input,
				upstream.instructions,
				registry,
				litellmRouter?.supportsNativeResponses?.(model) ?? false,
			);
			return { object: "response.input_tokens", input_tokens: countInputTokens(messages, registry.chatTools) };
		});
	}
	if (!prefixed) {
		registerRoute(router, { method: "post", path: "/cursor/chat/completions" }, async (req, res) => {
			if (req.body && "input" in req.body) {
				if (litellmRouter) {
					req.body = resolveCodingClientModel(req.body, litellmRouter, true);
				}
				return createHandler(req, res);
			}
			throw ApiError.badRequest("Cursor request must include input or messages");
		});
	}
	if (prefixed) {
		registerRoute(router, { method: "post", path: `${options.basePath}/responses` }, createHandler);
		registerRoute(router, { method: "get", path: `${options.basePath}/responses/:id` }, responseStorageNotImplemented);
		registerRoute(router, { method: "delete", path: `${options.basePath}/responses/:id` }, responseStorageNotImplemented);
	} else {
		registerRoute(router, { method: "post", path: "/v1/responses" }, createHandler);
		registerRoute(router, { method: "post", path: "/responses" }, createHandler);
		registerRoute(router, { method: "get", path: "/v1/responses/:id" }, responseStorageNotImplemented);
		registerRoute(router, { method: "get", path: "/responses/:id" }, responseStorageNotImplemented);
		registerRoute(router, { method: "delete", path: "/v1/responses/:id" }, responseStorageNotImplemented);
		registerRoute(router, { method: "delete", path: "/responses/:id" }, responseStorageNotImplemented);
	}
}
/**
 * Restore only the upstream copy; public request logging and client output retain the original input.
 * @param db - Router database.
 * @param req - Authenticated request.
 * @param body - Public Responses request.
 */
async function restoreResponsesInput(db: DrizzleDb | undefined, req: Request, body: ResponsesCreateRequest) {
	const items =
		typeof body.input === "string"
			? [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }]
			: body.input;
	if (!Array.isArray(items)) {
		return { body: body, imageHistory: undefined };
	}
	if (!items.every(isRecord)) {
		throw ApiError.badRequest("input item 格式无效");
	}
	const imageHistory = createImageCompletionHistory(db, req, "responses", items);
	const projected = projectHistoricalResponseImages((await imageHistory?.restore()) ?? items, true, false);
	return { body: projected === items ? body : { ...body, input: projected }, imageHistory: imageHistory };
}

function createResponsesHandler(
	litellmRouter: LiteLLMRouter | undefined,
	db: DrizzleDb | undefined,
	resolveModel?: (req: Request, model: string) => Promise<string>,
) {
	return async (req: Request, res: Response): Promise<Record<string, unknown> | undefined> => {
		if (!litellmRouter) {
			throw ApiError.unavailable("Responses 创建暂未实现");
		}
		const reqBody = req.body as ResponsesCreateRequest;
		const requestedModel = reqBody.model;
		if (!requestedModel || typeof requestedModel !== "string") {
			throw ApiError.badRequest("model 字段缺失");
		}
		if (reqBody.input === undefined) {
			throw ApiError.badRequest("input 字段缺失");
		}
		validateResponsesPersistenceOptions(reqBody);
		// 授权对象是客户端请求的公开模型名（对 /codex-api/v1 即 Codex 默认 slug）；
		// 路由、能力判断与计费归因使用解析后的实际模型组。
		if (req.auth) {
			runCommonChecks(req.auth, requestedModel);
		}
		const model = resolveModel ? await resolveModel(req, requestedModel) : requestedModel;

		const { body: prepared, declarations: toolDeclarations } = await prepareResponsesTools(litellmRouter, model, reqBody);
		const toolRegistry = buildResponsesToolRegistry(toolDeclarations);
		const { body: upstreamBody, imageHistory } = await restoreResponsesInput(db, req, prepared);
		const messages = buildResponsesMessages(
			upstreamBody.input,
			upstreamBody.instructions,
			toolRegistry,
			litellmRouter.supportsNativeResponses?.(model) ?? false,
		);
		const optionalParams = buildResponsesOptionalParams(prepared, toolRegistry);
		optionalParams[ROUTER_CALL_TYPE_PARAM] = "responses";
		// 原生 Responses 请求体总是随参数下发：支持原生 Responses 的 provider（含 CLIProxy）
		// 会原样转发，客户端与上游之间不再因为兼容端点优先而降级成 chat——降级会丢掉
		// reasoning 增量，并把工具参数合并成单个块；不支持原生 Responses 的 provider 由
		// 路由层回落到 chat。
		optionalParams[ROUTER_RESPONSES_BODY_PARAM] = buildNativeResponsesRequestBody(upstreamBody, toolRegistry);
		// 记账与 Dashboard TTFT 的起点：请求到达代理的时刻（含 body 解析、鉴权与费用预留）。
		const startTime = requestArrivalTime(req);
		const spend = await new SpendUseCase(db, litellmRouter).begin(req, model, {
			callType: CallType.AResponses,
			requestBody: reqBody,
			startTime: startTime,
		});
		const requestId = spend?.requestId;
		// Responses 的解析轨迹在这里创建并发布：非流式直接传给 Router，流式交给中转模块。
		// 请求作用域一建立就发布，Router 每次推进解析都会重新发布，在途行因此在本轮上游
		// 请求发出之前就能显示实际执行模型，而不是一直停在客户端请求的别名上。
		const modelResolutionTrace = createPublishedModelResolutionTrace();
		const visionAudit = createVisionCapabilityAuditHook({ db: db, req: req, parentRequestId: requestId });
		const imageGenerationAudit = createImageGenerationCapabilityAuditHook({ db: db, req: req, parentRequestId: requestId });
		const webAudit = createWebCapabilityAuditHook({ db: db, req: req, parentRequestId: requestId });
		const visionImageStore = createVisionImageStore(db);
		spend?.markProviderStarted();

		try {
			if (reqBody.stream === true) {
				await handleResponsesStream({
					imageHistory: imageHistory,
					upstreamBody: upstreamBody,
					litellmRouter: litellmRouter,
					model: model,
					messages: messages,
					optionalParams: optionalParams,
					requestBody: reqBody,
					req: req,
					res: res,
					db: db,
					requestId: requestId,
					spend: spend,
					visionImageStore: visionImageStore,
					toolRegistry: toolRegistry,
					modelResolutionTrace: modelResolutionTrace,
				});
				return undefined;
			}

			let providerCompleted = false;
			try {
				const nativeResponses = litellmRouter.supportsNativeResponses?.(model) ?? false;
				const capabilityMessages = messages as unknown as Array<Record<string, unknown>>;
				const preparedVision = await prepareOpenAIVisionRequest(litellmRouter, model, capabilityMessages, visionImageStore);
				const preparedImageGeneration = await prepareOpenAIImageGenerationRequest(
					litellmRouter,
					model,
					capabilityMessages,
					visionImageStore,
				);
				// 非原生 Responses 上游看不到托管工具类型（type: "web_search"），
				// 交给能力层改写成可调用函数；原生上游继续自己执行。
				// 只把托管网络工具（type: "web_search" 等）交给能力层改写； Responses 形态的
				// 函数工具已经在 toolRegistry.chatTools 里有 chat 版本，重复传入会让上游收到无法解析的 schema。
				const hostedWebToolDeclarations = nativeResponses
					? []
					: toolDeclarations.effective.filter((tool) => typeof tool?.type === "string" && tool.type.startsWith("web_"));
				const capabilityDeclaredTools = [...toolRegistry.chatTools, ...hostedWebToolDeclarations];
				const preparedWeb = await prepareOpenAIWebRequest(litellmRouter, model, capabilityMessages, capabilityDeclaredTools);
				const result =
					preparedVision || preparedImageGeneration || preparedWeb
						? await runOpenAIBuiltinCapabilityAgentLoop(
								litellmRouter,
								model,
								capabilityMessages,
								optionalParams,
								nativeResponses
									? createNativeResponsesCapabilityCompletion(
											litellmRouter,
											upstreamBody,
											capabilityMessages,
											toolRegistry,
										)
									: undefined,
								{
									visionAudit: visionAudit,
									imageGenerationAudit: imageGenerationAudit,
									imageHistory: imageHistory,
									webAudit: webAudit,
									visionImageStore: visionImageStore,
									preparedVision: preparedWeb ? undefined : preparedVision,
									preparedWeb: preparedWeb,
									workerComplete: createPlainWorkerCompletion(litellmRouter),
								},
							)
						: await litellmRouter.completion(model, messages as never, optionalParams, modelResolutionTrace);
				providerCompleted = true;
				const responseReceivedAt = markFirstContentFrame(req);
				const spendInfo = (result as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
				calculateAndSetCost(result as unknown as ModelResponse, model, spendInfo?.customCostPerToken);
				const usage = result["usage"] as Record<string, unknown> | undefined;
				const isNativeResponses = result["_responseProtocol"] === "responses";
				const response = isNativeResponses
					? buildNativeResponsesClientObject(result, reqBody, toolRegistry)
					: mapChatCompletionToResponse(result, reqBody, toolRegistry);
				if (usage?.["cost"] !== undefined) {
					injectResponseCostHeader(res, usage["cost"] as number);
				}
				copyProviderHeaders(result, res);
				const responseFailed = response["status"] === "failed";
				if (!responseFailed && Array.isArray(response.output)) {
					await imageHistory?.bind(response.output);
				}
				const storedResponse = { ...response };
				copyBuiltinBookkeeping(storedResponse, result);
				await commitResponsesSpend(spend, {
					model: model,
					requestBody: reqBody,
					response: storedResponse,
					usage: usage,
					spendInfo: spendInfo,
					completionStartTime: responseReceivedAt,
					endTime: responseReceivedAt,
					upstreamLogContext: getUpstreamLogContext(result),
					status: responseFailed ? SpendLogStatus.Failure : SpendLogStatus.Success,
					...getResultModelResolutionMetadata(result),
				});
				return response;
			} catch (error) {
				if (providerCompleted) {
					throw error;
				}
				await commitResponsesSpend(spend, {
					model: model,
					requestBody: reqBody,
					error: error,
					endTime: new Date(),
					upstreamLogContext: getUpstreamLogContext(error),
					status: SpendLogStatus.Failure,
					...getResultModelResolutionMetadata(error as unknown as Record<string, unknown>),
				});
				throw error;
			}
		} finally {
			spend?.stop();
		}
	};
}

function validateResponsesPersistenceOptions(body: ResponsesCreateRequest): void {
	if (body["background"] === true) {
		throw new ApiError(501, "Responses background mode 尚未实现", "not_implemented");
	}
	if (body["store"] === true) {
		throw new ApiError(501, "Responses 持久化尚未实现；请设置 store=false", "not_implemented");
	}
	if (body["previous_response_id"] !== undefined && body["previous_response_id"] !== null) {
		throw new ApiError(501, "previous_response_id 依赖 Responses 持久化，当前尚未实现", "not_implemented");
	}
	if (body["conversation"] !== undefined && body["conversation"] !== null) {
		throw new ApiError(501, "Responses conversation 状态尚未实现", "not_implemented");
	}
}

function responseStorageNotImplemented(): never {
	throw new ApiError(501, "Responses retrieve/delete 未实现；当前仅支持 create", "not_implemented");
}
