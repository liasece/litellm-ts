/**
 * WebUI 支撑端点
 *
 * Python LiteLLM Dashboard 会在首页并发读取一批配置、列表和静态信息。
 * 这些端点不是模型代理核心路径，但缺失会导致复制来的 WebUI 大量 401/404。
 *
 * 本文件拆分为两类：
 * - 公开端点：WebUI 启动时无 cookie 也要拉取（model cost map、provider fields 等），
 *   注册到 publicRouter。
 * - 鉴权端点：依赖 token / master_key 的配置/列表，注册到鉴权 router。
 *
 * 具体实现按职责拆到 `webui/`：角色校验、配置与展示设置、Usage 日报、内置能力执行链
 * 各自独立成模块，本文件只保留路由注册与它们直接使用的装配代码。
 */

import type { Router } from "express";
import compression from "compression";
import { registerRoute } from "../core/api/registerRoute";
import { UsageActivityCache } from "./UsageActivityCache";
import { ApiError, HTTP_STATUS } from "../core/api/ApiError";
import type { ServiceConfig } from "../core/config";
import { dbConfigProvider } from "../core/config/DbConfigProvider";
import type { DrizzleDb } from "../core/db/Database";
import { configRepositoryFor } from "../repositories/ConfigRepository";
import { webUiSupportRepositoryFor } from "../repositories/WebUiSupportRepository";
import type { Router as LiteLLMRouter } from "../router/Router";
import type { RouterModelGroupAliasValue } from "../types/router";
import { buildModelGroupOverrides } from "../router/ModelOverrides";
import { validateModelGroupAliases } from "../shared/ModelGroupAlias";
import {
	auditModelReferences,
	describeDanglingReference,
	isModelReferenceValidationPossible,
	loadModelReferenceState,
	type ModelReferenceState,
} from "../usecases/model/ModelReferences";
import { validateFallbackEntries } from "../shared/FallbackEntry";
import { PROXY_ADMIN_USER_ID } from "../types/webUiSession";
import { modelCostMapService, type ModelCostMapService } from "../cost/ModelCostMapService";
import { BUILTIN_CAPABILITIES_CONFIG_PARAM, normalizeBuiltinCapabilitiesConfig } from "../capabilities/BuiltinCapabilitiesConfig";
import { logger } from "./webui/logging";
import { assertProxyAdmin, WEB_UI_AVAILABLE_ROLES, WebUiUserRole } from "./webui/roles";
import {
	buildActiveCallbacksResponse,
	CONFIG_UPDATE_SECTIONS,
	deepMergeConfigValue,
	getEffectiveGeneralSettings,
	isRecord,
	makeSsoUiSettingsResponse,
	makeUiSettingsResponse,
	parseConfigFieldRequest,
	PROVIDER_CREATE_FIELDS,
	resolveLogoImage,
	type ConfigFieldRequestBody,
	type ConfigUpdateRequestBody,
	type ProviderCreateInfo,
	type UiSettingsResponse,
} from "./webui/settings";
import type { DailyActivityRouteConfig, DailyActivityRow } from "./webui/dailyActivity/aggregation";
import { buildDailyActivityHandler } from "./webui/dailyActivity/handler";
import { validateCapabilityExecutors, type BuiltinCapabilityCredentialLister } from "./webui/builtinCapability";

enum ConfigFieldType {
	INTEGER = "Integer",
	BOOLEAN = "Boolean",
	STRING = "String",
	LIST = "List",
	PYDANTIC_MODEL = "PydanticModel",
}

/**
 * 注册 WebUI 公开支撑端点（无鉴权）。
 *
 * 这些端点在 WebUI 启动/首页加载时即被请求，缺失或鉴权会触发 401/404。
 * @param router - publicRouter（无 authMiddleware）
 * @param costMapService
 */
export function registerWebUiSupportPublicRoutes(router: Router, costMapService: ModelCostMapService = modelCostMapService): void {
	const uiSettings = (): UiSettingsResponse => makeUiSettingsResponse();

	// ── UI 偏好（无 cookie 时也要返回默认值） ──

	/** UI 偏好设置，WebUI 启动时无 token 也需要 */
	registerRoute(router, { method: "get", path: "/get/ui_settings" }, uiSettings);

	/**
	 * UI 主题设置（logo/favicon URL）。
	 * 对齐 Python：数据源为 DB litellm_settings.ui_theme_config（LiteLLM_Config 表，
	 * WebUI Theme 设置页写入），响应含 values + field_schema。
	 */
	registerRoute(router, { method: "get", path: "/get/ui_theme_settings" }, async () => {
		const litellmSettings = await dbConfigProvider.getParam("litellm_settings");
		const themeConfig = isRecord(litellmSettings["ui_theme_config"]) ? litellmSettings["ui_theme_config"] : {};
		return {
			values: {
				logo_url: typeof themeConfig["logo_url"] === "string" ? themeConfig["logo_url"] : null,
				favicon_url: typeof themeConfig["favicon_url"] === "string" ? themeConfig["favicon_url"] : null,
			},
			field_schema: {
				description: "Configuration for UI theme customization",
				properties: {
					logo_url: {
						description: "URL or path to custom logo image. Can be a local file path or HTTP/HTTPS URL",
						type: "string",
					},
					favicon_url: {
						description: "URL to custom favicon image. Must be an HTTP/HTTPS URL to a .ico, .png, or .svg file",
						type: "string",
					},
				},
			},
		};
	});

	/** SSO UI 偏好（dashboard 启动时拉取） */
	registerRoute(router, { method: "get", path: "/sso/get/ui_settings" }, makeSsoUiSettingsResponse);

	/**
	 * get_image：返回 UI logo 图片（image/jpeg）。
	 * 对齐 Python get_image：HTTP/HTTPS logo URL 下载并缓存（内存缓存）；
	 * 无自定义 logo 或下载失败时回退内置默认 logo（src/data/logo.jpg）。
	 * logo URL 来源：UI_LOGO_PATH env > DB ui_theme_config.logo_url。
	 */
	registerRoute(router, { method: "get", path: "/get_image" }, async (_req, res) => {
		const body = await resolveLogoImage();
		res.type("image/jpeg").send(body);
	});

	// ── 公开端点：model cost map ──

	// 编辑器只列出候选模型和供应商。投影随不可变价格快照更新，原有全量响应仍按原始 JSON 返回。
	const providerCatalogs = new WeakMap<ReturnType<ModelCostMapService["getSnapshot"]>, string>();
	router.get("/public/litellm_model_cost_map", compression({ level: 1 }));
	registerRoute(router, { method: "get", path: "/public/litellm_model_cost_map" }, (req, res) => {
		const snapshot = costMapService.getSnapshot();
		res.type("application/json");
		if (req.query.view !== "providers") {
			res.send(snapshot.rawJson);
			return;
		}
		let body = providerCatalogs.get(snapshot);
		if (body === undefined) {
			const items: Record<string, string> = Object.create(null);
			for (const [name, entry] of Object.entries(snapshot.map)) {
				if (typeof entry.litellm_provider === "string") {
					items[name] = entry.litellm_provider;
				}
			}
			body = JSON.stringify(items);
			providerCatalogs.set(snapshot, body);
		}
		res.send(body);
	});

	/** Provider 凭据字段元数据，WebUI 用于动态渲染 provider 特定的表单 */
	registerRoute(router, { method: "get", path: "/public/providers/fields" }, (): readonly ProviderCreateInfo[] => PROVIDER_CREATE_FIELDS);
}

/**
 * 注册 WebUI 鉴权支撑端点。
 * @param router - 已经过鉴权的 Router
 * @param config - 服务配置
 * @param db - Drizzle 数据库实例（LiteLLM_Config 写路径：/config/update、/config/field/*、/update/ui_theme_settings）
 * @param litellmRouter - 可选 LiteLLM Router；提供时 /config/update 写 router_settings 后立即热应用（批次 C1）
 * @param credentialService - 可选 Credential 服务；提供时保存内置能力前会校验直连执行者引用的凭据存在
 */
export function registerWebUiSupportRoutes(
	router: Router,
	config: ServiceConfig,
	db: DrizzleDb,
	litellmRouter?: LiteLLMRouter,
	credentialService?: BuiltinCapabilityCredentialLister,
): void {
	const configRepository = configRepositoryFor(db);

	// 注：/get/ui_settings、/get/ui_theme_settings、/sso/get/ui_settings、/get_image
	// 等无需鉴权的端点已移到 registerWebUiSupportPublicRoutes

	/**
	 * 列出某类配置的可用字段及当前值。
	 *
	 * Python LiteLLM 实现见 `litellm/proxy/proxy_server.py:12225-12371`
	 * （`get_config_list`），返回 `List[ConfigList]`，每个元素含 `field_name`、
	 * `field_type`、`field_description`、`field_value`、`stored_in_db`、
	 * `field_default_value`、`premium_field?`、`nested_fields?`（`_types.py:2096-2114`）。
	 * 协议源码：https://github.com/BerriAI/litellm/blob/main/litellm/proxy/proxy_server.py
	 *
	 * WebUI `useProxyConfig` 直接对返回值调用 `.find`（如
	 * `n.find(e => e.field_name === "store_model_in_db")`），所以必须返回数组而不是
	 * 按顶级配置节分组的对象。ModelSettingsModal 渲染时也会读取 `field_value`、
	 * `field_default_value`、`stored_in_db` 等字段；删除字段会让对应设置项在 WebUI 不可配置。
	 */
	const generalSettingsFields: ReadonlyArray<{
		readonly field_name: string;
		readonly field_type: ConfigFieldType;
		readonly field_description: string;
		readonly field_default_value: unknown;
	}> = [
		{
			field_name: "max_parallel_requests",
			field_type: ConfigFieldType.INTEGER,
			field_description: "maximum parallel requests for each api key",
			field_default_value: null,
		},
		{
			field_name: "global_max_parallel_requests",
			field_type: ConfigFieldType.INTEGER,
			field_description: "global max parallel requests to allow for a proxy instance.",
			field_default_value: null,
		},
		{
			field_name: "max_request_size_mb",
			field_type: ConfigFieldType.INTEGER,
			field_description: "max request size in MB, if a request is larger than this size it will be rejected",
			field_default_value: null,
		},
		{
			field_name: "max_response_size_mb",
			field_type: ConfigFieldType.INTEGER,
			field_description: "max response size in MB, if a response is larger than this size it will be rejected",
			field_default_value: null,
		},
		{
			field_name: "pass_through_endpoints",
			field_type: ConfigFieldType.PYDANTIC_MODEL,
			field_description: "list of pass-through endpoints",
			field_default_value: null,
		},
		{
			field_name: "store_model_in_db",
			field_type: ConfigFieldType.BOOLEAN,
			field_description: "store model definitions in the database",
			field_default_value: null,
		},
		{
			field_name: "store_prompts_in_spend_logs",
			field_type: ConfigFieldType.BOOLEAN,
			field_description: "store prompt text in spend logs",
			field_default_value: null,
		},
		{
			field_name: "store_upstream_logs_in_spend_logs",
			field_type: ConfigFieldType.BOOLEAN,
			field_description: "store provider upstream request and response details in spend logs",
			field_default_value: null,
		},
		{
			field_name: "maximum_spend_logs_retention_period",
			field_type: ConfigFieldType.STRING,
			field_description: "retention period for spend logs (e.g. '30d')",
			field_default_value: null,
		},
		{
			field_name: "websearch_override_target_model",
			field_type: ConfigFieldType.STRING,
			field_description: "target model used for Anthropic requests with only a forced web_search tool",
			field_default_value: null,
		},
		{
			field_name: "mcp_internal_ip_ranges",
			field_type: ConfigFieldType.LIST,
			field_description: "internal IP ranges allowed to call MCP servers",
			field_default_value: null,
		},
		{
			field_name: "mcp_trusted_proxy_ranges",
			field_type: ConfigFieldType.LIST,
			field_description: "trusted proxy IP ranges for MCP",
			field_default_value: null,
		},
		{
			field_name: "always_include_stream_usage",
			field_type: ConfigFieldType.BOOLEAN,
			field_description: "always include usage in streaming responses",
			field_default_value: null,
		},
		{
			field_name: "forward_client_headers_to_llm_api",
			field_type: ConfigFieldType.BOOLEAN,
			field_description: "forward client headers to the upstream LLM API",
			field_default_value: null,
		},
		{
			field_name: "mcp_required_fields",
			field_type: ConfigFieldType.LIST,
			field_description: "required fields for MCP server configurations",
			field_default_value: null,
		},
	];

	registerRoute(router, { method: "get", path: "/config/list" }, async (req) => {
		// Python get_config_list 的 config_type 为必填 Literal["general_settings"]
		// （litellm/proxy/proxy_server.py:12231-12232）：
		// 缺省 → 422 missing；其他取值 → 422 literal_error（FastAPI 校验语义）。
		const configType = req.query.config_type as string | undefined;
		if (configType === undefined) {
			throw ApiError.unprocessableEntity([{ loc: ["query", "config_type"], msg: "Field required", type: "missing" }]);
		}
		if (configType !== "general_settings") {
			throw ApiError.unprocessableEntity([
				{ loc: ["query", "config_type"], msg: "Input should be 'general_settings'", type: "literal_error" },
			]);
		}
		const generalSettings = await getEffectiveGeneralSettings(config);
		const dbGeneralSettings = await dbConfigProvider.getParam("general_settings");
		return generalSettingsFields.map((field) => {
			const fieldValue = field.field_name in generalSettings ? (generalSettings as Record<string, unknown>)[field.field_name] : null;
			// stored_in_db：值来自 DB → true；来自 yaml → false；未配置 → null（对齐 Python get_config_list）
			const storedInDb = field.field_name in dbGeneralSettings ? true : field.field_name in generalSettings ? false : null;
			return {
				field_name: field.field_name,
				field_type: field.field_type,
				field_description: field.field_description,
				field_value: fieldValue,
				stored_in_db: storedInDb,
				field_default_value: field.field_default_value,
				premium_field: false,
				nested_fields: null,
			};
		});
	});

	const getRoutableModelCandidates = () => {
		if (!litellmRouter) {
			throw ApiError.httpException(HTTP_STATUS.BAD_REQUEST, { error: "Router is not available" });
		}
		return { data: litellmRouter.getAvailableModelNames() };
	};

	registerRoute(router, { method: "get", path: "/config/routable_model/options" }, getRoutableModelCandidates);
	registerRoute(router, { method: "get", path: "/config/websearch_override_target_model/options" }, getRoutableModelCandidates);

	/**
	 * Built-in capability manager data. Reading is available to authenticated
	 * model editors; mutation remains proxy-admin only.
	 */
	registerRoute(router, { method: "get", path: "/builtin-capabilities" }, async () => {
		const configValue = normalizeBuiltinCapabilitiesConfig((await configRepository.getParam(BUILTIN_CAPABILITIES_CONFIG_PARAM)) ?? {});
		const availableModelOptions = litellmRouter?.getAvailableModelNames() ?? [];
		return {
			capabilities: configValue,
			available_models: availableModelOptions,
			image_generation_available_models: availableModelOptions,
			web_available_models: availableModelOptions,
		};
	});

	registerRoute(router, { method: "put", path: "/builtin-capabilities" }, async (req) => {
		assertProxyAdmin(req);
		if (!isRecord(req.body)) {
			throw ApiError.badRequest("At least one capability setting is required");
		}
		const hasVision = Object.prototype.hasOwnProperty.call(req.body, "vision");
		const hasImageGeneration = Object.prototype.hasOwnProperty.call(req.body, "image_generation");
		const hasWeb = Object.prototype.hasOwnProperty.call(req.body, "web");
		if (
			(!hasVision && !hasImageGeneration && !hasWeb) ||
			(hasVision && !isRecord(req.body["vision"])) ||
			(hasImageGeneration && !isRecord(req.body["image_generation"])) ||
			(hasWeb && !isRecord(req.body["web"]))
		) {
			throw ApiError.badRequest("vision, image_generation and web capability settings must be objects when provided");
		}
		const storedConfig = (await configRepository.getParam(BUILTIN_CAPABILITIES_CONFIG_PARAM)) ?? {};
		const currentConfig = normalizeBuiltinCapabilitiesConfig(storedConfig);
		const configValue = normalizeBuiltinCapabilitiesConfig({
			vision: hasVision ? req.body["vision"] : currentConfig.vision,
			image_generation: hasImageGeneration ? req.body["image_generation"] : currentConfig.image_generation,
			web: hasWeb ? req.body["web"] : currentConfig.web,
		});
		const vision = configValue.vision;
		const imageGeneration = configValue.image_generation;
		const web = configValue.web;
		const availableModelOptions = litellmRouter?.getAvailableModelNames() ?? [];
		const availableModels = new Set(availableModelOptions.map((candidate) => candidate.model_name));
		// 直连执行者只引用命名 Credential，保存前先确认该 Credential 存在，
		// 避免把拼错的凭据名持久化后要到第一次联网调用才失败。
		const credentialNames =
			credentialService === undefined
				? undefined
				: new Set((await credentialService.list()).map((credential) => credential.credential_name));
		if (hasVision) {
			validateCapabilityExecutors(
				"vision",
				vision,
				availableModels,
				undefined,
				isRecord(req.body["vision"]) ? req.body["vision"] : undefined,
			);
		}
		if (hasWeb) {
			validateCapabilityExecutors(
				"web",
				web,
				availableModels,
				credentialNames,
				isRecord(req.body["web"]) ? req.body["web"] : undefined,
			);
		}
		if (hasImageGeneration) {
			validateCapabilityExecutors(
				"image_generation",
				imageGeneration,
				availableModels,
				undefined,
				isRecord(req.body["image_generation"]) ? req.body["image_generation"] : undefined,
			);
		}
		// 只规范化本次提交的能力；未提交的能力原样保留。
		// 否则一次只改 vision 的保存会把管理员从未编辑过的 web 配置重写成新结构，
		// 让持久化内容与「只改了一项」的意图不符，也会让回滚变得不可判定。
		const nextStoredConfig: Record<string, unknown> = isRecord(storedConfig) ? { ...storedConfig } : {};
		const keepOrWrite = (capability: "vision" | "image_generation" | "web", submitted: boolean): void => {
			// 已提交：写入规范化结果。未提交但库里已有：原样保留。
			// 未提交且库里没有：补上规范化默认值，保证存储文档与响应结构一致。
			if (!submitted && Object.prototype.hasOwnProperty.call(nextStoredConfig, capability)) {
				return;
			}
			nextStoredConfig[capability] = configValue[capability];
		};
		keepOrWrite("vision", hasVision);
		keepOrWrite("image_generation", hasImageGeneration);
		keepOrWrite("web", hasWeb);
		await configRepository.upsertParam(BUILTIN_CAPABILITIES_CONFIG_PARAM, nextStoredConfig);
		return {
			capabilities: configValue,
			available_models: availableModelOptions,
			image_generation_available_models: availableModelOptions,
			web_available_models: availableModelOptions,
		};
	});

	/**
	 * 更新配置（对齐 Python update_config，proxy_server.py:11930）。
	 * general_settings / litellm_settings / router_settings / environment_variables
	 * 各段深合并进现有 DB 值后 upsert（合并不是整段替换）。
	 * 后续请求会直接查询数据库；但并发门禁的等待队列不绑定请求快照，因此
	 * 写入 model_group_alias 后要立即把生效上限通知 Router，唤醒已有的排队者。
	 */
	registerRoute(router, { method: "post", path: "/config/update" }, async (req) => {
		const body = (req.body ?? {}) as ConfigUpdateRequestBody;
		let aliasConcurrencyConfigTouched = false;
		// Reject invalid schedules before writing any section of the request.
		for (const section of ["general_settings", "router_settings"] as const) {
			const incoming = body[section];
			if (isRecord(incoming) && Object.prototype.hasOwnProperty.call(incoming, "model_group_alias")) {
				try {
					validateModelGroupAliases(incoming.model_group_alias);
					validateModelGroupAliases(
						{
							...incoming.model_group_alias,
							...buildModelGroupOverrides(litellmRouter?.getDeployments?.() ?? []),
						},
						{ checkNameUniqueness: false },
					);
				} catch (error) {
					throw ApiError.badRequest(error instanceof Error ? error.message : "Invalid model group aliases");
				}
			}
			// fallbacks 是运行期直接决定请求落到哪个模型的配置，写坏一次就可能把流量送到
			// 没有额度的模型上，因此在入库前校验条目形态（目标列表 / targets + recurse）。
			if (isRecord(incoming) && Object.prototype.hasOwnProperty.call(incoming, "fallbacks")) {
				try {
					validateFallbackEntries(incoming.fallbacks);
				} catch (error) {
					throw ApiError.badRequest(error instanceof Error ? error.message : "Invalid fallbacks");
				}
			}
		}
		for (const section of CONFIG_UPDATE_SECTIONS) {
			const incoming = body[section];
			if (incoming === undefined) {
				continue;
			}
			const existing = (await configRepository.getParam(section)) ?? {};
			const merged = deepMergeConfigValue(existing, incoming) as Record<string, unknown>;
			// model_group_alias 是完整映射，不是 patch。否则 UI 删除 alias 时，
			// 被省略的旧 key 会被递归深合并保留。
			if (
				(section === "router_settings" || section === "general_settings") &&
				Object.prototype.hasOwnProperty.call(incoming, "model_group_alias") &&
				isRecord(incoming.model_group_alias)
			) {
				merged["model_group_alias"] = structuredClone(incoming.model_group_alias);
				aliasConcurrencyConfigTouched = true;
			}
			// 引用悬空守卫：模型组与别名是配置里被引用的名字，改配置时把引用改成
			// 不存在的名字（改名只改一处）会在下一次路由时静默失效。只拦截本次更新
			// 新引入的悬空——库里既有悬空由 GET /model/references/audit 报告并另行修复。
			// 模型表为空（全新安装）时无从解析，跳过校验。
			if (section === "router_settings" || section === "general_settings") {
				const state = await loadModelReferenceState(db);
				if (isModelReferenceValidationPossible(state)) {
					const before = auditModelReferences(state);
					const mergedState: ModelReferenceState = {
						...state,
						...(section === "router_settings" ? { routerSettings: merged } : {}),
						...(section === "general_settings" ? { generalSettings: merged } : {}),
					};
					const after = auditModelReferences(mergedState);
					const known = new Set(before.dangling.map((item) => `${item.surface}\0${item.path}\0${item.name}`));
					const introduced = after.dangling.filter((item) => !known.has(`${item.surface}\0${item.path}\0${item.name}`));
					if (introduced.length > 0) {
						// 用合并后的状态描述：回退条目把目标链一起带出来，读者能直接看到
						// 「哪个键失败后会落到谁」，而不是只看到一个悬空名字。
						const summary = introduced
							.slice(0, 5)
							.map((item) => describeDanglingReference(mergedState, item))
							.join("; ");
						throw ApiError.badRequest(
							`配置引用了不存在的模型或别名（${summary}${introduced.length > 5 ? ` 等 ${introduced.length} 处` : ""}）。` +
								"先创建模型/别名，或用 POST /model/rename 级联改名",
						);
					}
				}
			}
			await configRepository.upsertParam(section, merged);
		}
		if (aliasConcurrencyConfigTouched && litellmRouter) {
			// 与 DatabaseRuntimeConfigService 的生效优先级一致：general_settings 先读，
			// router_settings 同名项覆盖。别名表每次是完整映射，{} 表示当前没有 alias。
			const generalSettings = await configRepository.getParam("general_settings");
			const routerSettings = await configRepository.getParam("router_settings");
			let effectiveAliases: Record<string, RouterModelGroupAliasValue> = {};
			if (isRecord(generalSettings) && isRecord(generalSettings["model_group_alias"])) {
				effectiveAliases = generalSettings["model_group_alias"] as Record<string, RouterModelGroupAliasValue>;
			}
			if (isRecord(routerSettings) && isRecord(routerSettings["model_group_alias"])) {
				effectiveAliases = routerSettings["model_group_alias"] as Record<string, RouterModelGroupAliasValue>;
			}
			litellmRouter.applyModelGroupAliasConcurrencyLimits(effectiveAliases);
		}
		return { message: "Config updated successfully" };
	});
	/**
	 * 更新 general_settings 单个字段（对齐 Python /config/field/update，proxy_server.py:12085）。
	 * 响应为 LiteLLM_Config 行形状 {param_name, param_value}。
	 */
	registerRoute(router, { method: "post", path: "/config/field/update" }, async (req) => {
		const body = (req.body ?? {}) as ConfigFieldRequestBody;
		const fieldName = parseConfigFieldRequest(body);
		if (!("field_value" in body)) {
			throw ApiError.unprocessableEntity([{ loc: ["body", "field_value"], msg: "Field required", type: "missing" }]);
		}
		if (fieldName === "websearch_override_target_model") {
			const candidates = litellmRouter?.getAvailableModelNames() ?? [];
			const fieldValue = body.field_value;
			if (
				typeof fieldValue !== "string" ||
				fieldValue.trim() === "" ||
				!candidates.some((candidate) => candidate.model_name === fieldValue)
			) {
				throw ApiError.httpException(HTTP_STATUS.BAD_REQUEST, { error: "Invalid websearch override target model" });
			}
		}
		const existing = (await configRepository.getParam("general_settings")) ?? {};
		const next = { ...existing, [fieldName]: body.field_value };
		await configRepository.upsertParam("general_settings", next);
		return { param_name: "general_settings", param_value: next };
	});
	/**
	 * 删除 general_settings 单个字段（对齐 Python /config/field/delete，proxy_server.py:12375）。
	 * DB 中不存在 general_settings 参数时返回 400（对齐 Python "Field name={} not in config"）。
	 */
	registerRoute(router, { method: "post", path: "/config/field/delete" }, async (req) => {
		const body = (req.body ?? {}) as ConfigFieldRequestBody;
		const fieldName = parseConfigFieldRequest(body);
		const next = await configRepository.deleteField("general_settings", fieldName);
		if (next === null) {
			throw ApiError.httpException(HTTP_STATUS.BAD_REQUEST, { error: `Field name=${fieldName} not in config` });
		}
		return { param_name: "general_settings", param_value: next };
	});
	/**
	 * 更新 UI 主题设置（对齐 Python update_ui_theme_settings，
	 * ui_crud_endpoints/proxy_setting_endpoints.py:821）。
	 * ui_theme_config 整体替换写入 litellm_settings。环境变量仍只作为部署时静态覆盖，
	 * 不再用数据库值修改进程环境，否则后续直接修改数据库会被旧环境值遮蔽。
	 */
	registerRoute(router, { method: "patch", path: "/update/ui_theme_settings" }, async (req) => {
		const body = (req.body ?? {}) as Record<string, unknown>;
		// exclude_none 语义：仅携带非 null 字段
		const themeData: Record<string, unknown> = {};
		for (const key of ["logo_url", "favicon_url"] as const) {
			const value = body[key];
			if (value !== undefined && value !== null) {
				themeData[key] = value;
			}
		}
		const existing = (await configRepository.getParam("litellm_settings")) ?? {};
		const next = { ...existing, ui_theme_config: themeData };
		await configRepository.upsertParam("litellm_settings", next);
		return {
			message: "UI theme settings updated successfully.",
			status: "success",
			theme_config: themeData,
		};
	});
	/**
	 * WebUI 侧栏用量指示器：已用用户数/团队数。
	 * 对齐 Python get_available_users / 前端 UsageIndicator 读取的字段；
	 * 本部署无企业许可，上限字段为 null（前端按“无上限”展示）。
	 */
	registerRoute(router, { method: "get", path: "/user/available_users" }, async () => {
		const usage = await webUiSupportRepositoryFor(db).countUsersAndTeams();
		return {
			total_users: null,
			total_users_used: usage.users,
			total_users_remaining: null,
			total_teams: null,
			total_teams_used: usage.teams,
			total_teams_remaining: null,
		};
	});
	registerRoute(router, { method: "get", path: "/user/available_roles" }, () => WEB_UI_AVAILABLE_ROLES);
	/**
	 * 许可信息（前端 UsageIndicator 读取 has_license/expiration_date/limits）。
	 * 定制：放开企业付费功能门禁，自托管全部功能对免费用户可用，因此没有许可文件。
	 */
	registerRoute(router, { method: "get", path: "/health/license" }, () => ({
		has_license: false,
		license_type: null,
		expiration_date: null,
		allowed_features: [],
		limits: { max_users: null, max_teams: null },
	}));
	// /team/list、/v2/team/list 由 createTeamRoutes（managementRouter）提供真实 DB 查询。
	// /organization/list 由 createOrganizationRoutes（managementRouter）提供真实 DB 查询。

	/**
	 * 当前生效回调清单（对齐 Python active_callbacks）。
	 * Python 各 litellm.* 列表元素为回调对象的 str()；TS 端以配置名表示。
	 */
	registerRoute(router, { method: "get", path: "/active/callbacks" }, () => buildActiveCallbacksResponse(config));
	/**
	 * 当前 WebUI 会话用户信息；登录后全局 layout 用它决定权限与菜单。
	 * @see https://github.com/BerriAI/litellm/blob/main/ui/litellm-dashboard/src/components/networking.tsx userInfoCall
	 */
	registerRoute(router, { method: "get", path: "/v2/user/info" }, () => ({
		user_id: PROXY_ADMIN_USER_ID,
		user_email: null,
		user_alias: null,
		user_role: WebUiUserRole.PROXY_ADMIN,
		spend: 0,
		max_budget: null,
		models: [],
		budget_duration: null,
		budget_reset_at: null,
		metadata: {},
		created_at: null,
		updated_at: null,
		sso_user_id: null,
		teams: [],
	}));

	// ── Usage / Logs 页面依赖的子端点 ──

	// Summary/detail/full 复用同一批近几天原始行；缓存按鉴权范围与过滤条件隔离。
	const usageActivityRowsCache = new UsageActivityCache<readonly DailyActivityRow[]>({
		onRefreshError: (error: unknown) =>
			logger.warn("Usage Activity 行缓存刷新失败", { error: error instanceof Error ? error.message : String(error) }),
	});

	const userDailyActivity: DailyActivityRouteConfig = {
		entityField: "user_id",
		filterParam: "user_ids",
		singleFilterParam: "user_id",
	};
	const dailyActivityRoutes: ReadonlyArray<readonly [string, DailyActivityRouteConfig]> = [
		[
			"/tag/daily/activity",
			{
				entityField: "tag",
				filterParam: "tags",
			},
		],
		[
			"/team/daily/activity",
			{
				entityField: "team_id",
				filterParam: "team_ids",
				excludeFilterParam: "exclude_team_ids",
			},
		],
		[
			"/organization/daily/activity",
			{
				entityField: "organization_id",
				filterParam: "organization_ids",
			},
		],
		[
			"/customer/daily/activity",
			{
				entityField: "end_user_id",
				filterParam: "end_user_ids",
			},
		],
		[
			"/agent/daily/activity",
			{
				entityField: "agent_id",
				filterParam: "agent_ids",
			},
		],
	];

	/** 用户每日活动聚合（Usage 页面 "Daily Spend" 图表） */
	registerRoute(
		router,
		{ method: "get", path: "/user/daily/activity/aggregated" },
		buildDailyActivityHandler(db, userDailyActivity, true, usageActivityRowsCache),
	);

	/** 用户每日活动（Usage 页面 Top Virtual Keys 表格） */
	registerRoute(
		router,
		{ method: "get", path: "/user/daily/activity" },
		buildDailyActivityHandler(db, userDailyActivity, false, usageActivityRowsCache),
	);
	for (const [routePath, routeConfig] of dailyActivityRoutes) {
		registerRoute(
			router,
			{ method: "get", path: routePath },
			buildDailyActivityHandler(db, routeConfig, false, usageActivityRowsCache),
		);
		registerRoute(
			router,
			{ method: "get", path: `${routePath}/aggregated` },
			buildDailyActivityHandler(db, routeConfig, true, usageActivityRowsCache),
		);
		registerRoute(router, { method: "get", path: `${routePath}/export` }, async (req, res) => {
			const result = await buildDailyActivityHandler(db, routeConfig, true, usageActivityRowsCache)(req);
			const lines = [
				"date,spend,prompt_tokens,completion_tokens,api_requests",
				...result.results.map((row) =>
					[row.date, row.metrics.spend, row.metrics.prompt_tokens, row.metrics.completion_tokens, row.metrics.api_requests].join(
						",",
					),
				),
			];
			res.type("text/csv").setHeader("Content-Disposition", 'attachment; filename="usage.csv"');
			res.send(lines.join("\r\n"));
		});
	}
}
