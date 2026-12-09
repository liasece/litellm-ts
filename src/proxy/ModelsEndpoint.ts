/**
 * Models 端点 — 列出可用模型和查询单个模型信息
 *
 * 对应 LiteLLM Python 的 /v1/models 和 /models 路由。
 * 模型数据来源于 Router 的 deployment 列表，以及配置在 `model_group_alias` 里的别名：
 * 别名是一个独立的可调用名字，指向某组部署，所以列表里它单独占一行，元信息照抄目标模型组，
 * 只有名字不同。这样只被授权了别名的调用方也能在列表里看到自己真正能请求的模型。
 * `hidden: true` 的别名只路由不列出，但仍然可以按名字调用。
 */

import { get, noAuth, req } from "../core/api/decorators";
import { ApiError } from "../core/api/ApiError";
import type { Router } from "../router/Router";
import type { Request } from "express";
import type { Deployment } from "../types/router";
import { sanitizeSensitiveValues } from "../core/api/sanitizeSensitiveValues";
import { dbConfigProvider } from "../core/config/DbConfigProvider";
import {
	BUILTIN_CAPABILITIES_CONFIG_PARAM,
	normalizeBuiltinCapabilitiesConfig,
	type BuiltinCapabilitiesConfig,
} from "../capabilities/BuiltinCapabilitiesConfig";
import { buildEnrichedModelInfo } from "./modelGroupBuilder";
import { canAuthAccessModel } from "../auth/AuthChecks";
import { claudeCodeModelId, isClaudeCodeClient, isCodexClient } from "./CodingClientModels";
import codexModelDefaults from "../data/codex_model_defaults.json";
import { isGeminiThinkingLevelModel } from "../protocol/shared/effort";

/** 网关认识的思考档位，从弱到强。 */
const REASONING_EFFORT_LADDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Gemini 3/4 对外声明的完整档位。
 *
 * `xhigh` 只有 Hydrogen 真收，`max` 一律收敛到该模型最强的一档；网关用收敛代替报错，
 * 所以对外可以照实声明，客户端也就不会在发请求之前把用户的选择砍掉。
 */
const GEMINI_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** OpenAI 兼容的模型对象定义 */
interface OpenAIModel {
	/** 模型唯一标识 */
	id: string;
	/** 对象类型，固定为 "model" */
	object: "model";
	/** 模型创建时间（Unix 时间戳，秒）；配置未提供时取进程启动时间 */
	created: number;
	/** 模型所属组织 */
	owned_by: string;
	/** 官方 OpenAI Model 的可选下线日期；没有公告时为 null。 */
	shutdown_date: string | null;
	/** 兼容扩展：最大输入 token 数；配置或成本表未提供时为 null。 */
	context_window: number | null;
	/** 兼容扩展：最大输出 token 数；配置或成本表未提供时为 null。 */
	max_output_tokens: number | null;
	/** Effective input modalities available through this LiteLLM model. */
	input_modalities: Array<"text" | "image">;
	/** Whether image input is accepted natively or through built-in vision. */
	supports_vision: boolean;
	/**
	 * 兼容扩展：是否接受 `reasoning_effort`。
	 *
	 * 编码客户端（pi、Codex 一类）会在发请求之前按这个字段和下面的档位表做校验，
	 * 缺字段时它们退回自己的默认表，往往只认到 `high`，于是把用户选的 `xhigh`、
	 * `max` 直接拦下，请求根本到不了网关。
	 */
	supports_reasoning: boolean;
	/** 兼容扩展：网关会兑现的思考档位；空数组表示这个模型不接受思考档位。 */
	supported_reasoning_levels: Array<{ effort: string; description: string }>;
}

/** OpenAI 兼容的模型列表响应 */
interface OpenAIModelListResponse {
	/** 对象类型，固定为 "list" */
	object: "list";
	/** 模型数据数组 */
	data: OpenAIModel[];
	/** Codex remote model-catalog shape, emitted alongside the OpenAI-compatible list. */
	models?: CodexModelInfo[];
}

interface AnthropicModelListResponse {
	data: Array<{ id: string; type: "model"; display_name: string; created_at: string }>;
	has_more: boolean;
	first_id: string | null;
	last_id: string | null;
}
type ModelListResponse = OpenAIModelListResponse | AnthropicModelListResponse;

/** Rich model metadata consumed by Codex's remote `/models` catalog. */
interface CodexModelInfo {
	slug: string;
	display_name: string;
	description: string | null;
	supported_reasoning_levels: Array<{ effort: string; description: string }>;
	shell_type: "unified_exec";
	visibility: "list";
	supported_in_api: boolean;
	priority: number;
	additional_speed_tiers: string[];
	service_tiers: Array<{ id: string; name: string; description: string }>;
	availability_nux: null;
	upgrade: null;
	base_instructions: string;
	include_skills_usage_instructions: boolean;
	include_plugin_usage_instructions: boolean;
	include_apps_usage_instructions: boolean;
	supports_reasoning_summary_parameter: boolean;
	default_reasoning_summary: "none";
	support_verbosity: boolean;
	default_verbosity: null;
	apply_patch_tool_type: null;
	web_search_tool_type: "text";
	truncation_policy: { mode: "bytes"; limit: number };
	supports_parallel_tool_calls: boolean;
	supports_image_detail_original: boolean;
	context_window: number | null;
	max_context_window: number | null;
	effective_context_window_percent: number;
	experimental_supported_tools: string[];
	input_modalities: Array<"text" | "image">;
	supports_search_tool: boolean;
	use_responses_lite: boolean;
}

/** 单个模型详细信息 */
interface ModelDetailResponse {
	/** 对象类型，固定为 "model" */
	object: "model";
	/** 模型唯一标识 */
	id: string;
	/** 模型创建时间（Unix 时间戳，秒） */
	created: number;
	/** 模型所属组织 */
	owned_by: string;
	/** 官方 OpenAI Model 的可选下线日期；没有公告时为 null。 */
	shutdown_date: string | null;
	/** 兼容扩展：最大输入 token 数；未配置时为 null。 */
	context_window: number | null;
	/** 兼容扩展：最大输出 token 数；未配置时为 null。 */
	max_output_tokens: number | null;
	/** 模型元信息 */
	model_info: Deployment["model_info"];
	/** 部署配置 */
	litellm_params: Deployment["litellm_params"];
}

/**
 * Models 控制器
 *
 * 提供 OpenAI 兼容的 /v1/models 端点。
 * GET /v1/models — 返回可用模型列表
 * GET /models — 同上（简写）
 * GET /v1/models/:model_id — 查询单个模型详情
 * GET /models/:model_id — 同上（简写）
 *
 * 列表除了 OpenAI 形状的 `data` 之外，还会在 Codex 客户端请求时附带 Codex 的远端模型目录
 * `models`。目录条目带同一段大段提示词，所以按请求方区分，不让其他客户端承担这份体积。
 */
export class ModelsController {
	/** created 的稳定兜底值：进程启动时间，避免同一模型每次请求返回不同时间戳。 */
	private readonly _fallbackCreated: number;

	/**
	 * @param _router - LiteLLM Router 实例
	 */
	constructor(private _router: Router) {
		this._fallbackCreated = Math.floor(Date.now() / 1000);
	}

	/**
	 * 获取所有可用模型列表
	 * @returns OpenAI 兼容的模型列表响应
	 */
	listModels(): Promise<OpenAIModelListResponse>;

	/**
	 *
	 */
	listModels(request: Request): Promise<ModelListResponse>;

	/**
	 * @param request
	 */
	@noAuth()
	@get("/v1/models")
	async listModels(@req() request?: Request): Promise<ModelListResponse> {
		return this._buildModelList(request);
	}

	/**
	 * 简写路径的模型列表
	 * @returns OpenAI 兼容的模型列表响应
	 */
	listModelsShort(): Promise<OpenAIModelListResponse>;

	/**
	 *
	 */
	listModelsShort(request: Request): Promise<ModelListResponse>;

	/**
	 * @param request
	 */
	@noAuth()
	@get("/models")
	async listModelsShort(@req() request?: Request): Promise<ModelListResponse> {
		return this._buildModelList(request);
	}

	/**
	 * 查询单个模型详情
	 * @param req - Express 请求对象
	 * @returns 模型详细信息，404 时返回错误
	 */
	@noAuth()
	@get("/v1/models/:model_id")
	async getModel(@req() req: Request): Promise<ModelDetailResponse> {
		return this._findModel(String(req.params.model_id), req);
	}

	/**
	 * 简写路径的单个模型查询
	 * @param req - Express 请求对象
	 * @returns 模型详细信息
	 */
	@noAuth()
	@get("/models/:model_id")
	async getModelShort(@req() req: Request): Promise<ModelDetailResponse> {
		return this._findModel(String(req.params.model_id), req);
	}

	/**
	 * 构建模型列表响应
	 *
	 * 别名和模型组走同一套元信息推导：别名不参与成本表查询（成本表里没有它的名字），
	 * 它照抄目标模型组的部署，因此费用、上下文窗口与能力都和直接请求目标模型一致。
	 * @param request
	 */
	private async _buildModelList(request?: Request): Promise<ModelListResponse> {
		const data: OpenAIModel[] = [];
		// 展示名与目录分开记：Anthropic 协商形状要用 display_name，但它不该依赖 Codex 目录是否构造。
		const displayNames = new Map<string, string>();
		// Codex 目录每条都带同一段 base_instructions（约 18 KB），模型越多响应越大，
		// 而只有 Codex 客户端的 /model 选单会消费它。其他调用方只要 data，不必为它付带宽，
		// 所以连条目本身都不构造，而不是先建好再丢掉。
		const wantsCodexCatalog = isCodexClient(request);
		const models: CodexModelInfo[] = [];
		const builtinCapabilities = await this._loadBuiltinCapabilities();
		const deployments = this._router.getDeployments?.() ?? [];
		const deploymentsByModel = new Map<string, Deployment[]>();
		for (const deployment of deployments) {
			if (
				deployment.model_info?.["discoverable"] === false ||
				(request?.auth && !canAuthAccessModel(request.auth, deployment.model_name))
			) {
				continue;
			}
			const group = deploymentsByModel.get(deployment.model_name);
			if (group) {
				group.push(deployment);
			} else {
				deploymentsByModel.set(deployment.model_name, [deployment]);
			}
		}

		// 别名单独成行：它以自己的名字被调用，元信息取自它指向的模型组。
		// 目标模型组本身可能因 discoverable/鉴权被过滤掉，但别名只要调用方有权限就照常列出——
		// 别名是独立授权单元，不能因为底层模型名没被列出就把它一起藏起来。
		for (const alias of this._router.getModelGroupAliasTargets?.() ?? []) {
			if (alias.hidden || (request?.auth && !canAuthAccessModel(request.auth, alias.alias))) {
				continue;
			}
			const visibleGroup = alias.deployments.filter((dep) => dep.model_info?.["discoverable"] !== false);
			if (visibleGroup.length === 0 || deploymentsByModel.has(alias.alias)) {
				continue;
			}
			deploymentsByModel.set(alias.alias, visibleGroup);
		}

		// 从 Router 的 deployment 列表中提取唯一模型名
		for (const [modelName, group] of deploymentsByModel) {
			const dep = group[0]!;
			const enrichedGroup = group.map((candidate) => this._enrichedModelInfo(candidate, builtinCapabilities));
			const supportsVision = enrichedGroup.some((info) => info["supports_vision"] === true);
			const inputModalities: Array<"text" | "image"> = supportsVision ? ["text", "image"] : ["text"];
			const reasoningLevels = this._supportedReasoningLevels(dep, enrichedGroup[0] ?? {});
			data.push({
				id: modelName,
				object: "model",
				created: this._createdAt(dep),
				owned_by: this._ownedBy(dep),
				shutdown_date: this._shutdownDate(dep),
				context_window: this._maxNumericField(enrichedGroup, ["max_input_tokens", "context_window", "context_length"]),
				max_output_tokens: this._maxNumericField(enrichedGroup, ["max_output_tokens", "max_completion_tokens"]),
				input_modalities: inputModalities,
				supports_vision: supportsVision,
				supports_reasoning: reasoningLevels.length > 0,
				supported_reasoning_levels: reasoningLevels,
			});
			displayNames.set(modelName, this._displayName(enrichedGroup, modelName));
			if (wantsCodexCatalog) {
				models.push(this._buildCodexModelInfo(modelName, enrichedGroup, inputModalities, models.length, reasoningLevels));
			}
		}

		if (request?.get?.("anthropic-version") || isClaudeCodeClient(request)) {
			const listing = data.map((model) => ({
				id: isClaudeCodeClient(request) ? claudeCodeModelId(model.id) : model.id,
				type: "model" as const,
				display_name: displayNames.get(model.id) ?? model.id,
				created_at: new Date(model.created * 1000).toISOString(),
			}));
			// Decorator handlers serialize both negotiated protocol shapes directly.
			return { data: listing, has_more: false, first_id: listing[0]?.id ?? null, last_id: listing.at(-1)?.id ?? null };
		}
		return wantsCodexCatalog ? { object: "list", data: data, models: models } : { object: "list", data: data };
	}

	/**
	 * 根据 model_id 查找模型详情
	 *
	 * 名字可以是模型组、部署的 `litellm_params.model`，也可以是别名：按别名查询时，
	 * 返回的是目标模型组的部署详情，但 `id` 仍然是调用方写的别名，
	 * 因为客户端只认这个名字。
	 * @param modelId - 模型 ID（逻辑模型名称或别名）
	 * @param request
	 * @throws {ApiError} 模型不存在时抛出 404 错误
	 */
	private async _findModel(modelId: string, request?: Request): Promise<ModelDetailResponse> {
		const deployments = this._router.getDeployments?.() ?? [];
		const builtinCapabilities = await this._loadBuiltinCapabilities();

		// 别名按它自己的名字鉴权：只授了别名的密钥拿不到底层模型名，反过来也一样。
		// 隐藏别名在这里照常可查——隐藏只表示不出现在列表里，按名字访问仍然成立。
		const alias = this._router.getModelGroupAliasTargets?.().find((candidate) => candidate.alias === modelId);
		// 允许通过完整的 model_name 或 litellm_params.model 匹配
		const dep = alias?.deployments[0] ?? deployments.find((d) => d.model_name === modelId || d.litellm_params.model === modelId);

		if (!dep) {
			throw ApiError.notFound(`模型 "${modelId}" 不存在`);
		}
		if (request?.auth && !canAuthAccessModel(request.auth, alias?.alias ?? dep.model_name)) {
			throw ApiError.notFound(`模型 "${modelId}" 不存在`);
		}

		const matchingDeployments = alias
			? alias.deployments
			: deployments.filter((candidate) => candidate.model_name === dep.model_name || candidate.litellm_params.model === modelId);
		const enrichedGroup = matchingDeployments.map((candidate) => this._enrichedModelInfo(candidate, builtinCapabilities));
		const supportsVision = enrichedGroup.some((info) => info["supports_vision"] === true);
		const publicModelInfo = sanitizeSensitiveValues(dep.model_info) as Deployment["model_info"];

		return {
			object: "model",
			id: modelId,
			created: this._createdAt(dep),
			owned_by: this._ownedBy(dep),
			shutdown_date: this._shutdownDate(dep),
			context_window: this._maxNumericField(enrichedGroup, ["max_input_tokens", "context_window", "context_length"]),
			max_output_tokens: this._maxNumericField(enrichedGroup, ["max_output_tokens", "max_completion_tokens"]),
			model_info: { ...publicModelInfo, supports_vision: supportsVision },
			litellm_params: sanitizeSensitiveValues(dep.litellm_params) as Deployment["litellm_params"],
		};
	}

	private async _loadBuiltinCapabilities(): Promise<BuiltinCapabilitiesConfig> {
		return normalizeBuiltinCapabilitiesConfig(await dbConfigProvider.getParam(BUILTIN_CAPABILITIES_CONFIG_PARAM));
	}

	private _enrichedModelInfo(dep: Deployment, builtinCapabilities: BuiltinCapabilitiesConfig): Record<string, unknown> {
		return buildEnrichedModelInfo(dep, "", undefined, builtinCapabilities);
	}

	/**
	 * OpenAI `owned_by`：优先部署的 custom_llm_provider，否则取模型前缀。
	 * @param dep - 部署
	 */
	private _ownedBy(dep: Deployment): string {
		return dep.litellm_params.custom_llm_provider ?? dep.litellm_params.model.split("/")[0] ?? "litellm";
	}

	/**
	 * 模型创建时间：读取配置的 created/created_at，缺省用进程启动时间，保证同一模型稳定。
	 * @param dep - 部署
	 */
	private _createdAt(dep: Deployment): number {
		const info = dep.model_info as Record<string, unknown> | undefined;
		const raw = info?.["created"] ?? info?.["created_at"];
		if (typeof raw === "number" && Number.isFinite(raw)) {
			return Math.floor(raw);
		}
		if (typeof raw === "string") {
			const parsed = Date.parse(raw);
			if (Number.isFinite(parsed)) {
				return Math.floor(parsed / 1000);
			}
		}
		return this._fallbackCreated;
	}

	/**
	 * 官方 OpenAI Model 的可选 shutdown_date；未配置时显式返回 null。
	 * @param dep - 部署
	 */
	private _shutdownDate(dep: Deployment): string | null {
		const raw = (dep.model_info as Record<string, unknown> | undefined)?.["shutdown_date"];
		return typeof raw === "string" && raw.trim().length > 0 ? raw : null;
	}

	/**
	 * 合并同组 deployment 的数值容量字段，取最大值；非正数和非数字忽略。
	 * @param group - 同组 enriched model_info
	 * @param keys - 候选字段名，按优先级排列
	 */
	private _maxNumericField(group: Record<string, unknown>[], keys: readonly string[]): number | null {
		let max: number | null = null;
		for (const info of group) {
			for (const key of keys) {
				const value = info[key];
				if (typeof value === "number" && Number.isFinite(value) && value > 0) {
					max = max === null ? value : Math.max(max, value);
				}
			}
		}
		return max;
	}

	/**
	 * 模型对外展示名：配置或价目表给了 display_name 就用它，否则用模型组名。
	 *
	 * 单独抽出来是因为它同时服务 Codex 目录条目和 Anthropic 协商列表，
	 * 后者原先从目录里反查，目录改成按需构造后那条隐式依赖就断了。
	 * @param enrichedGroup - 同组 enriched model_info
	 * @param modelName - 模型组名
	 */
	private _displayName(enrichedGroup: Record<string, unknown>[], modelName: string): string {
		const value = enrichedGroup[0]?.["display_name"];
		return typeof value === "string" ? value : modelName;
	}

	/**
	 * 模型对外声明的思考档位。
	 *
	 * 越接近部署配置的来源越可信：先看部署自己写的 `supported_reasoning_levels`，再看
	 * Dashboard 里按档位分开的 `supports_<effort>_reasoning_effort` 开关，最后才按
	 * `supports_reasoning` 推断。只有能力开关时按模型族推断：Gemini 3/4 把不认的档位
	 * 收敛到最接近的一档而不是报错，所以完整声明；其它模型只声明通用的三档，因为它们的
	 * 上游多半会直接拒绝更高的档位。部署强制指定的档位一并列出，网关自己强制的东西不
	 * 可能不被支持。
	 * @param dep - 部署；用上游模型名判断模型族
	 * @param info - 该部署 enriched 后的 model_info
	 */
	private _supportedReasoningLevels(dep: Deployment, info: Record<string, unknown>): Array<{ effort: string; description: string }> {
		const explicit = info["supported_reasoning_levels"];
		if (Array.isArray(explicit) && explicit.length > 0) {
			return explicit.flatMap((entry: unknown) => {
				if (typeof entry === "string") {
					return [{ effort: entry, description: entry }];
				}
				const row = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : undefined;
				const effort = row?.["effort"];
				if (typeof effort !== "string") {
					return [];
				}
				const description = row?.["description"];
				return [{ effort: effort, description: typeof description === "string" ? description : effort }];
			});
		}
		const flagged = REASONING_EFFORT_LADDER.filter((effort) => info[`supports_${effort}_reasoning_effort`] === true);
		if (flagged.length > 0) {
			return flagged.map((effort) => ({ effort: effort, description: effort }));
		}
		if (info["supports_reasoning"] !== true) {
			return [];
		}
		const model = typeof dep.litellm_params?.model === "string" ? dep.litellm_params.model : "";
		const levels: string[] = [...(isGeminiThinkingLevelModel(model) ? GEMINI_REASONING_LEVELS : ["low", "medium", "high"])];
		const forced = info["force_reasoning_effort"];
		if (typeof forced === "string" && !levels.includes(forced)) {
			levels.push(forced);
		}
		return levels.map((effort) => ({ effort: effort, description: effort }));
	}

	private _buildCodexModelInfo(
		modelName: string,
		enrichedGroup: Record<string, unknown>[],
		inputModalities: Array<"text" | "image">,
		priority: number,
		reasoningLevels: Array<{ effort: string; description: string }>,
	): CodexModelInfo {
		const contextWindows = enrichedGroup
			.map((info) => info["max_input_tokens"])
			.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
		const contextWindow = contextWindows.length > 0 ? Math.max(...contextWindows) : null;
		const info = enrichedGroup[0] ?? {};
		const tiers = Array.isArray(info["service_tiers"]) ? info["service_tiers"] : [];
		const serviceTiers = tiers.flatMap((tier: unknown) => {
			if (typeof tier === "string") {
				return [{ id: tier, name: tier, description: "" }];
			}
			if (typeof tier !== "object" || tier === null || typeof (tier as Record<string, unknown>)["id"] !== "string") {
				return [];
			}
			const row = tier as Record<string, unknown>;
			return [
				{
					id: row["id"] as string,
					name: typeof row["name"] === "string" ? row["name"] : (row["id"] as string),
					description: typeof row["description"] === "string" ? row["description"] : "",
				},
			];
		});
		return {
			slug: modelName,
			display_name: this._displayName(enrichedGroup, modelName),
			description: `LiteLLM logical model ${modelName}`,
			supported_reasoning_levels: reasoningLevels,
			shell_type: "unified_exec",
			visibility: "list",
			supported_in_api: true,
			priority: priority,
			additional_speed_tiers: [],
			service_tiers: serviceTiers,
			availability_nux: null,
			upgrade: null,
			base_instructions: codexModelDefaults.base_instructions,
			include_skills_usage_instructions: false,
			include_plugin_usage_instructions: false,
			include_apps_usage_instructions: false,
			supports_reasoning_summary_parameter: false,
			default_reasoning_summary: "none",
			support_verbosity: false,
			default_verbosity: null,
			apply_patch_tool_type: null,
			web_search_tool_type: "text",
			truncation_policy: { mode: "bytes", limit: 10_000 },
			supports_parallel_tool_calls: enrichedGroup.some((info) => info["supports_parallel_function_calling"] === true),
			supports_image_detail_original: false,
			context_window: contextWindow,
			max_context_window: contextWindow,
			effective_context_window_percent: 95,
			experimental_supported_tools: [],
			input_modalities: inputModalities,
			supports_search_tool: false,
			use_responses_lite: false,
		};
	}
}
