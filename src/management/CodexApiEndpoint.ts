/**
 * Codex API 的配置读写与默认模型映射视图。
 *
 * `/codex-api/v1` 把 Codex 客户端固定的默认 slug 映射到管理员选择的模型组；
 * 这份独立映射存在 `general_settings.codex_api`，与通用 `model_group_alias`
 * 分开：后者是公开模型名与密钥授权单元，而 Codex 默认 slug 是客户端兼容层。
 * 页面与接口都需要全部默认 slug 及当前解析目标，因此视图在这里统一计算。
 */

import type { Request, Router } from "express";
import { registerRoute } from "../core/api/registerRoute";
import { ApiError } from "../core/api/ApiError";
import type { DrizzleDb } from "../core/db/Database";
import type { Router as LiteLLMRouter } from "../router/Router";
import { configRepositoryFor } from "../repositories/ConfigRepository";
import {
	CODEX_DEFAULT_MODELS,
	CODEX_DEFAULT_MODEL_VERSION,
	codexApiTargetFor,
	readCodexApiSettings,
	validateCodexApiSettings,
	type CodexApiSettings,
} from "../proxy/codex/CodexApiSettings";

/** 页面与接口共用的配置视图。 */
export interface CodexApiConfigView {
	/** 当前保存的原始配置。 */
	readonly config: CodexApiSettings;
	/** 全部 Codex 默认 slug 及其当前解析结果。 */
	readonly models: ReadonlyArray<{
		/** Codex 默认模型 slug。 */
		readonly slug: string;
		/** Codex 官方显示名。 */
		readonly display_name: string;
		/** Codex 官方说明。 */
		readonly description: string;
		/** Codex 官方可见性。 */
		readonly visibility: "list" | "hide";
		/** Codex 官方排序键。 */
		readonly priority: number;
		/** 当前实际解析到的目标；没有可用目标时为 null。 */
		readonly target: string | null;
		/** 逐 slug 覆盖目标；继承默认或未配置时为 null。 */
		readonly explicit_target: string | null;
	}>;
	/** 快照对应的 Codex 版本。 */
	readonly codex_version: string;
}

/**
 * 构造当前配置视图；target 是解析后的路由目标（含 default_model 与同名回落）。
 * explicit_target 只包含逐 slug 的覆盖，UI 据此区分“继承默认”与“单独指定”。
 * @param generalSettings - 当前 `general_settings`
 * @param litellmRouter - 在线 Router，用目标是否可路由决定 target
 * @returns 配置与全部默认 slug 的解析视图
 */
function buildView(generalSettings: Record<string, unknown> | null, litellmRouter: LiteLLMRouter | undefined): CodexApiConfigView {
	const config = readCodexApiSettings(generalSettings);
	const isRoutable = (model: string): boolean => litellmRouter?.hasModel(model) ?? false;
	return {
		config: config,
		codex_version: CODEX_DEFAULT_MODEL_VERSION,
		models: CODEX_DEFAULT_MODELS.map((model) => ({
			slug: model.slug,
			display_name: model.display_name,
			description: model.description,
			visibility: model.visibility,
			priority: model.priority,
			target: codexApiTargetFor(model.slug, config, isRoutable) ?? null,
			explicit_target: config.aliases[model.slug] ?? null,
		})),
	};
}

/**
 * 注册 Codex API 管理端点（挂在 /codex-api/config）。
 * @param router - 管理端 Express Router
 * @param db - Drizzle 数据库
 * @param litellmRouter - 用于校验目标是否可路由与计算当前目标
 */
export function createCodexApiManagementRoutes(router: Router, db: DrizzleDb, litellmRouter?: LiteLLMRouter): void {
	const configRepository = configRepositoryFor(db);
	const hasModel = (model: string): boolean => litellmRouter?.hasModel(model) ?? false;

	registerRoute(router, { method: "get", path: "/codex-api/config" }, async (_req: Request) => {
		return buildView(await configRepository.getParam("general_settings"), litellmRouter);
	});

	registerRoute(router, { method: "post", path: "/codex-api/config" }, async (req: Request) => {
		let config: CodexApiSettings;
		try {
			config = validateCodexApiSettings(req.body, hasModel);
		} catch (error) {
			throw ApiError.badRequest(error instanceof Error ? error.message : "Invalid Codex API configuration");
		}
		const existing = (await configRepository.getParam("general_settings")) ?? {};
		const next = { ...existing };
		if (config.default_model === undefined && Object.keys(config.aliases).length === 0) {
			delete next["codex_api"];
		} else {
			next["codex_api"] = {
				...(config.default_model === undefined ? {} : { default_model: config.default_model }),
				aliases: { ...config.aliases },
			};
		}
		await configRepository.upsertParam("general_settings", next);
		return buildView(next, litellmRouter);
	});
}
