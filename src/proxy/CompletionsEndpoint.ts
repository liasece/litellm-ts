/**
 * Completions 端点 — 文本补全（传统）
 *
 * 对应 OpenAI 的 /v1/completions 端点（text-davinci 等模型的遗留接口）。
 * 委托 LiteLLM Router 处理路由、重试和降级。
 */

import type { Router } from "express";
import { registerRoute } from "../core/api/registerRoute";
import { requestArrivalTime } from "../core/api/RequestArrival";
import { markFirstContentFrame } from "../spend/FirstContentFrame";
import { writeOpenAICompletionChunk } from "./OpenAICompletionStream";
import { ApiError } from "../core/api/ApiError";
import { classifyClientError } from "../core/api/ClientErrorCode";
import { isForwardableUpstreamHeader } from "../core/api/upstreamHeaders";
import { stripInternalFields } from "../core/api/stripInternalFields";
import type { DrizzleDb } from "../core/db/Database";
import { createModuleLogger } from "../core/utils/logger";
import type { Router as LiteLLMRouter } from "../router/Router";
import type { DeploymentSpendInfo } from "../types/spendInfo";
import { runCommonChecks } from "../auth/AuthChecks";
import { calculateAndSetCost, injectResponseCostHeader } from "../spend/log/SpendCost";
import { SpendUseCase } from "../usecases/spend/SpendUseCase";
import type { SpendSession } from "../usecases/spend/SpendUseCase";
import { CallType } from "../types/spend";
import type { ModelResponse } from "../types/openai";
import { getResultModelResolutionMetadata } from "../router/ModelResolutionTrace";
import { getUpstreamLogContext } from "../router/UpstreamLogContext";

const logger = createModuleLogger("Proxy:Completions");

/**
 * 注册 Completions 路由到 Express Router
 * @param expressRouter - Express Router 实例
 * @param litellmRouter - LiteLLM Router 实例
 * @param db - 数据库实例
 */
export function registerCompletionsRoutes(expressRouter: Router, litellmRouter: LiteLLMRouter, db: DrizzleDb): void {
	const handler = createCompletionsHandler(litellmRouter, db);

	registerRoute(expressRouter, { method: "post", path: "/v1/completions" }, handler);
	registerRoute(expressRouter, { method: "post", path: "/completions" }, handler);
	registerRoute(expressRouter, { method: "post", path: "/engines/*/completions" }, handler);
	registerRoute(expressRouter, { method: "post", path: "/openai/deployments/*/completions" }, handler);
}

function getPathModel(req: import("express").Request): unknown {
	return req.params.model ?? req.params[0];
}

/**
 * 创建 Completions 请求处理器
 *
 * 将 prompt 包装为单条 user 消息后委托 Router.completion。
 * @param litellmRouter - LiteLLM Router 实例
 * @param db - 数据库实例
 */
function createCompletionsHandler(litellmRouter: LiteLLMRouter, db: DrizzleDb) {
	const spendUseCase = new SpendUseCase(db, litellmRouter);
	return async (req: import("express").Request, res: import("express").Response): Promise<unknown> => {
		const model = getPathModel(req) ?? req.body.model;
		if (!model || typeof model !== "string") {
			throw ApiError.badRequest("model 字段缺失");
		}
		if (req.auth) {
			runCommonChecks(req.auth, model);
		}

		const prompt = req.body.prompt;
		if (prompt === undefined) {
			throw ApiError.badRequest("prompt 字段缺失");
		}

		// Router 仍使用 chat message 作为统一入口；原始 prompt 保留给 provider 层对齐 text-completion 协议。
		const promptText = Array.isArray(prompt) ? prompt.join("") : String(prompt);
		const messages = [{ role: "user", content: promptText }];
		const optionalParams: Record<string, unknown> = { ...req.body };
		delete optionalParams.model;
		optionalParams["prompt"] = prompt;

		// 记账与 Dashboard TTFT 的起点：请求到达代理的时刻（含 body 解析、鉴权与费用预留）。
		const startTime = requestArrivalTime(req);
		const spend = await spendUseCase.begin(req, model, {
			callType: CallType.ACompletion,
			requestBody: req.body,
			startTime: startTime,
		});
		try {
			spend?.markProviderStarted();
			if (req.body.stream === true) {
				await handleStreamingCompletion(litellmRouter, model, messages, optionalParams, {
					spend: spend,
					req: req,
					res: res,
				});
				return undefined;
			}

			let providerCompleted = false;
			try {
				const result = await litellmRouter.completion(model, messages, optionalParams);
				providerCompleted = true;
				const completionStartTime = markFirstContentFrame(req);
				const spendInfo = (result as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
				calculateAndSetCost(result as unknown as ModelResponse, model, spendInfo?.customCostPerToken);
				const usage = result["usage"] as Record<string, unknown> | undefined;
				await spend?.settle({
					model: model,
					modelGroup: model,
					modelId: spendInfo?.modelId,
					customLlmProvider: spendInfo?.customLlmProvider,
					apiBase: spendInfo?.apiBase,
					customCostPerToken: spendInfo?.customCostPerToken,
					deploymentModel: spendInfo?.deploymentModel,
					completionStartTime: completionStartTime,
					messages: prompt,
					response: result,
					upstreamLogContext: getUpstreamLogContext(result),
					usage: usage,
					...getResultModelResolutionMetadata(result),
				});
				if (usage?.["cost"] !== undefined) {
					injectResponseCostHeader(res, usage["cost"] as number);
				}
				copyProviderHeaders(result, res);
				return result;
			} catch (error) {
				if (providerCompleted) {
					throw error;
				}
				await recordProviderFailure({ spend: spend, req: req, model: model }, error);
				throw error;
			}
		} finally {
			spend?.stop();
		}
	};
}

async function handleStreamingCompletion(
	litellmRouter: LiteLLMRouter,
	model: string,
	messages: Array<{ role: string; content: string }>,
	optionalParams: Record<string, unknown>,
	context: {
		spend: SpendSession | undefined;
		req: import("express").Request;
		res: import("express").Response;
	},
): Promise<void> {
	const { spend, req, res } = context;
	let streamResult: Record<string, unknown>;
	try {
		streamResult = await litellmRouter.completion(model, messages, optionalParams);
	} catch (error) {
		await recordProviderFailure({ spend: spend, req: req, model: model }, error);
		throw error;
	}

	const stream = streamResult["stream"];
	if (streamResult["_stream"] !== true || !isAsyncIterable(stream)) {
		const contractError = ApiError.unavailable("Provider 未返回流式响应");
		await recordProviderFailure({ spend: spend, req: req, model: model }, contractError);
		throw contractError;
	}

	const iterator = stream[Symbol.asyncIterator]();
	let first: IteratorResult<Record<string, unknown>>;
	try {
		first = await iterator.next();
	} catch (error) {
		await recordProviderFailure({ spend: spend, req: req, model: model }, error);
		throw error;
	}

	copyProviderHeaders(streamResult, res);
	res.status(200);
	res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
	res.setHeader("Cache-Control", "no-cache");
	res.setHeader("Connection", "keep-alive");
	res.flushHeaders();

	let usage: Record<string, unknown> | undefined;
	let lastChunk: Record<string, unknown> | undefined;
	try {
		let current = first;
		while (!current.done) {
			lastChunk = current.value;
			const chunkUsage = current.value["usage"];
			if (typeof chunkUsage === "object" && chunkUsage !== null) {
				usage = chunkUsage as Record<string, unknown>;
			}
			writeOpenAICompletionChunk(req, res, stripInternalFields(current.value));
			current = await iterator.next();
		}
		res.write("data: [DONE]\n\n");
		res.end();
	} catch (error) {
		await recordProviderFailure({ spend: spend, req: req, model: model }, error);
		// 旧实现直接结束响应，下游只看到被截断的流、拿不到任何错误分类；补一帧标准
		// OpenAI 错误帧，让客户端能按 429/5xx 等真实分类决定是否重试。
		const classification = classifyClientError(error);
		if (!res.writableEnded) {
			res.write(
				`data: ${JSON.stringify({
					error: {
						message: error instanceof Error ? error.message : String(error),
						type: classification.openAiType,
						param: null,
						code: classification.code,
					},
				})}\n\n`,
			);
		}
		res.end();
		return;
	}

	if (spend === undefined) {
		return;
	}
	const spendInfo = (streamResult as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
	try {
		await spend.settle({
			model: model,
			modelGroup: model,
			modelId: spendInfo?.modelId,
			customLlmProvider: spendInfo?.customLlmProvider,
			apiBase: spendInfo?.apiBase,
			customCostPerToken: spendInfo?.customCostPerToken,
			deploymentModel: spendInfo?.deploymentModel,
			messages: req.body.prompt,
			response: lastChunk,
			upstreamLogContext: getUpstreamLogContext(streamResult),
			usage: usage,
			...getResultModelResolutionMetadata(streamResult),
		});
	} catch (accountingError) {
		// SSE 已完成，生产 trackSpendLog 会先尝试释放 reservation；此处只能记录账务错误。
		logger.error("流式 Completions 花费账务提交失败", { error: accountingError, requestId: spend.requestId });
	}
}

async function recordProviderFailure(
	context: {
		spend: SpendSession | undefined;
		req: import("express").Request;
		model: string;
	},
	providerError: unknown,
): Promise<void> {
	const { spend, req, model } = context;
	await spend?.fail({
		model: model,
		modelGroup: model,
		messages: req.body.prompt,
		error: providerError,
		upstreamLogContext: getUpstreamLogContext(providerError),
		...getResultModelResolutionMetadata(providerError as unknown as Record<string, unknown>),
	});
}

function copyProviderHeaders(result: Record<string, unknown>, res: import("express").Response): void {
	const providerHeaders = result["_providerHeaders"];
	if (typeof providerHeaders !== "object" || providerHeaders === null) {
		return;
	}
	for (const [key, value] of Object.entries(providerHeaders)) {
		if (typeof value === "string" && isForwardableUpstreamHeader(key) && !res.getHeader(key)) {
			res.setHeader(key, value);
		}
	}
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Record<string, unknown>> {
	return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}
