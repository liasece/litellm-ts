/**
 * Codex API 入口 `/codex-api/v1`。
 *
 * Codex 客户端按自定义 provider 的 base_url 发 `/responses`，并按 base_url 或
 * model_catalog_url 取 `/models`。这里把两份入口放在同一前缀下：模型目录返回
 * Codex 默认模型 slug 的目录，推理请求先把 slug 解析到管理员映射的普通模型组，
 * 再走现有 Responses 处理器与 Router。默认 slug 不会进入全局 model_group_alias，
 * 因此不会占掉通用模型名，也不需要逐个改虚拟密钥白名单。目录与推理按公开
 * slug 做密钥授权（与别名一致，是独立授权单元），解析后的模型只负责路由。
 */

import type { Request, Router } from "express";
import { ApiError } from "../../core/api/ApiError";
import { registerRoute } from "../../core/api/registerRoute";
import { dbConfigProvider } from "../../core/config/DbConfigProvider";
import type { DrizzleDb } from "../../core/db/Database";
import { canAuthAccessModel } from "../../auth/AuthChecks";
import {
	BUILTIN_CAPABILITIES_CONFIG_PARAM,
	normalizeBuiltinCapabilitiesConfig,
	type BuiltinCapabilitiesConfig,
} from "../../capabilities/BuiltinCapabilitiesConfig";
import type { Router as LiteLLMRouter } from "../../router/Router";
import { configRepositoryFor } from "../../repositories/ConfigRepository";
import { buildEnrichedModelInfo } from "../modelGroupBuilder";
import { registerResponsesApiRoutes } from "../ResponsesApiEndpoints";
import { buildCodexModelInfo, codexSupportedReasoningLevels, type CodexModelInfo } from "../CodexModelCatalog";
import {
	CODEX_DEFAULT_MODELS,
	codexApiTargetFor,
	isCodexDefaultModel,
	readCodexApiSettings,
	resolveCodexRequestModel,
	type CodexApiSettings,
} from "../../core/config/CodexApiSettings";
import type { Deployment } from "../../types/router";

/** `/codex-api/v1` 的模型目录响应。 */
export interface CodexApiModelsResponse {
	/** 当前调用方可见的 Codex 默认模型目录。 */
	readonly models: CodexModelInfo[];
}

function deploymentsForTarget(target: string, router: LiteLLMRouter): Deployment[] {
	const alias = router.getModelGroupAliasTargets?.().find((entry) => entry.alias === target);
	if (alias) {
		return alias.deployments;
	}
	return (router.getDeployments?.() ?? []).filter((deployment) => deployment.model_name === target);
}

function inputModalitiesFor(enrichedGroup: Record<string, unknown>[]): Array<"text" | "image"> {
	return enrichedGroup.some((info) => info["supports_vision"] === true) ? ["text", "image"] : ["text"];
}

async function loadSettings(db: DrizzleDb | undefined): Promise<CodexApiSettings> {
	if (!db) {
		return { aliases: {} };
	}
	const general = await configRepositoryFor(db).getParam("general_settings");
	return readCodexApiSettings(general);
}

/**
 * 构建当前调用方可见的 Codex 目录。
 *
 * 目录项的能力字段来自实际承接路由的部署，名字/描述/优先级/可见性来自 Codex
 * 默认目录；这样旧会话的 model slug 能稳定命中，而 Codex 不会按不存在的档位或
 * 上下文发请求。未配置目标且也没有同名路由模型的 slug 不列出，避免把必然失败
 * 的选项放进客户端选择器。
 * @param req - 入站请求；鉴权信息用于按公开 slug 过滤
 * @param router - 在线 Router
 * @param settings - 当前 Codex API 配置
 * @returns Codex 目录响应
 */
async function buildModelsResponse(req: Request, router: LiteLLMRouter, settings: CodexApiSettings): Promise<CodexApiModelsResponse> {
	const builtinCapabilities: BuiltinCapabilitiesConfig = normalizeBuiltinCapabilitiesConfig(
		(await dbConfigProvider.getParam(BUILTIN_CAPABILITIES_CONFIG_PARAM)) ?? {},
	);
	const hasModel = (model: string): boolean => router.hasModel(model);
	const models: CodexModelInfo[] = [];
	for (const defaultModel of [...CODEX_DEFAULT_MODELS].sort((left, right) => left.priority - right.priority)) {
		const target = codexApiTargetFor(defaultModel.slug, settings, hasModel);
		if (!target) {
			continue;
		}
		// 授权按公开 slug 判断：Codex 默认别名与 model_group_alias 一样是独立授权单元。
		if (req.auth && !canAuthAccessModel(req.auth, defaultModel.slug)) {
			continue;
		}
		const deployments = deploymentsForTarget(target, router);
		if (deployments.length === 0) {
			continue;
		}
		const enrichedGroup = deployments.map((deployment) => buildEnrichedModelInfo(deployment, "", undefined, builtinCapabilities));
		const reasoningLevels = codexSupportedReasoningLevels(deployments[0]!, enrichedGroup[0] ?? {});
		const inputModalities = inputModalitiesFor(enrichedGroup);
		models.push(
			buildCodexModelInfo({
				slug: defaultModel.slug,
				displayName: defaultModel.display_name,
				description: defaultModel.description,
				visibility: defaultModel.visibility,
				priority: defaultModel.priority,
				enrichedGroup: enrichedGroup,
				inputModalities: inputModalities,
				reasoningLevels: reasoningLevels,
			}),
		);
	}
	return { models: models };
}

/**
 * 注册 Codex API 推理与目录路由。
 * @param router - 推理路由（proxyRouter，已挂鉴权、预算与 runtimeConfig 中间件）
 * @param litellmRouter - 在线 Router，提供部署与别名元数据
 * @param db - Drizzle 数据库（读取 general_settings.codex_api）
 */
export function registerCodexApiRoutes(router: Router, litellmRouter: LiteLLMRouter, db?: DrizzleDb): void {
	const resolveModel = async (requested: string): Promise<string> => {
		const settings = await loadSettings(db);
		try {
			return resolveCodexRequestModel(requested, settings, (model) => litellmRouter.hasModel(model));
		} catch (error) {
			if (!isCodexDefaultModel(requested)) {
				throw error;
			}
			throw ApiError.badRequest(error instanceof Error ? error.message : "Codex model alias is not configured");
		}
	};

	registerRoute(router, { method: "get", path: "/codex-api/v1/models" }, async (req) => {
		const settings = await loadSettings(db);
		return buildModelsResponse(req, litellmRouter, settings);
	});
	registerResponsesApiRoutes(router, litellmRouter, db, {
		basePath: "/codex-api/v1",
		resolveModel: (model) => resolveModel(model),
	});
}
