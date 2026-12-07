/**
 * WebUI 配置与展示设置
 *
 * dashboard 启动与设置页依赖的一批只读投影：UI 偏好、主题 logo、provider 表单字段、
 * 回调清单，以及 /config/* 的配置合并与字段校验。它们只依赖配置仓储与静态数据，与
 * 路由注册无关，因此从支撑端点文件拆出；路由文件只保留注册与参数装配。
 * 合并与校验规则对齐 Python update_config / ConfigGeneralSettings 的语义，
 * 改动会影响 WebUI 保存配置的结果，需与 dashboard 契约同步。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ServiceConfig } from "../../core/config";
import { dbConfigProvider } from "../../core/config/DbConfigProvider";
import { ApiError, HTTP_STATUS } from "../../core/api/ApiError";
import { SUBSCRIPTION_PROVIDERS } from "../../subscriptions/SubscriptionProviders";
import providerCreateFieldsJson from "../../data/provider_create_fields.json";

/**
 * 模型成本映射表原始 JSON 文本（对齐 Python `litellm.model_cost` 全量内容，
 * 构建期复制到 dist/data —— 见 package.json build 脚本）。
 * 数据源：https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json
 *
 * 刻意不经 JSON.parse/JSON.stringify 往返：JS Number 不区分 1 与 1.0，
 * 重新序列化会把 Python 响应中的浮点字面量（如 1.0、60.0）折叠为整数字面量，
 * 造成与 Python 响应的数值类型差异。直接透传原始文本实现字节级一致。
 * __dirname 布局：dist/proxy/webui → ../../data（生产）；src/proxy/webui → ../../data（ts-jest）。
 */
/** 内置默认 logo（Python litellm/proxy/logo.jpg 复刻） */
const DEFAULT_LOGO: Buffer = fs.readFileSync(path.join(__dirname, "..", "..", "data", "logo.jpg"));

/** get_image 内存缓存（对齐 Python cached_logo.jpg 语义：进程生命周期内缓存一次下载结果） */
let cachedLogo: { readonly url: string; readonly body: Buffer } | null = null;

/**
 * 解析 logo 图片内容（对齐 Python get_image 优先级与回退链）：
 * UI_LOGO_PATH env > DB ui_theme_config.logo_url > 默认 logo；
 * HTTP/HTTPS URL 下载成功即缓存，下载失败回退默认 logo。
 */
export async function resolveLogoImage(): Promise<Buffer> {
	const litellmSettings = await dbConfigProvider.getParam("litellm_settings");
	const themeConfig = isRecord(litellmSettings["ui_theme_config"]) ? litellmSettings["ui_theme_config"] : {};
	const dbLogoUrl = typeof themeConfig["logo_url"] === "string" ? themeConfig["logo_url"] : null;
	const logoPath = process.env.UI_LOGO_PATH ?? dbLogoUrl;

	if (logoPath && logoPath.startsWith("http://") === false && logoPath.startsWith("https://") === false) {
		// 本地路径（对齐 Python FileResponse 行为）；不存在则回退默认
		if (fs.existsSync(logoPath)) {
			return fs.readFileSync(logoPath);
		}
		return DEFAULT_LOGO;
	}

	if (logoPath) {
		if (cachedLogo && cachedLogo.url === logoPath) {
			return cachedLogo.body;
		}
		try {
			const response = await fetch(logoPath, { signal: AbortSignal.timeout(5_000) });
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			if (response.ok && contentType.startsWith("image/")) {
				const body = Buffer.from(await response.arrayBuffer());
				cachedLogo = { url: logoPath, body: body };
				return body;
			}
		} catch {
			// 下载失败回退默认 logo（对齐 Python 异常路径）
		}
	}
	return DEFAULT_LOGO;
}
/**
 * 判断值是否为普通对象，数组与 null 都返回 false。
 * @param value - 待判断的值
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * /config/update 请求体（对齐 Python ConfigYAML，proxy/_types.py:2294）。
 * 模型只经 LiteLLM_ProxyModelTable 与管理接口维护，请求体中的 model_list 不解析。
 */
export interface ConfigUpdateRequestBody {
	/** 要合并进 general_settings 的补丁。 */
	readonly general_settings?: Record<string, unknown>;
	/** 要合并进 litellm_settings 的补丁。 */
	readonly litellm_settings?: Record<string, unknown>;
	/** 要合并进 router_settings 的补丁。 */
	readonly router_settings?: Record<string, unknown>;
	/** 以环境变量形式给出的配置补丁。 */
	readonly environment_variables?: Record<string, unknown>;
}

/** /config/update 支持写入 DB 的配置段 */
export const CONFIG_UPDATE_SECTIONS = ["general_settings", "litellm_settings", "router_settings", "environment_variables"] as const;

/**
 * 配置段深合并（对齐 Python update_config 的"合并不是整段替换"语义）：
 * 嵌套对象递归合并，数组/标量由 override 整体替换。
 * @param base - 现有 DB 值
 * @param override - 请求携带的新值（优先）
 */
export function deepMergeConfigValue(base: unknown, override: unknown): unknown {
	if (isRecord(base) && isRecord(override)) {
		const merged: Record<string, unknown> = { ...base };
		for (const [key, value] of Object.entries(override)) {
			merged[key] = deepMergeConfigValue(base[key], value);
		}
		return merged;
	}
	return override;
}

/**
 * 有效 general_settings：yaml 原值为底，DB 值覆盖（对齐 Python get_config 的 DB 优先语义）。
 * 每次调用都直接查询数据库，因此写入或外部 DB 修改会在下一次读取时生效。
 * @param config - 服务配置
 */
export async function getEffectiveGeneralSettings(config: ServiceConfig): Promise<Record<string, unknown>> {
	const fileSettings = config.generalSettingsRaw ?? {};
	const dbSettings = await dbConfigProvider.getParam("general_settings");
	return { ...fileSettings, ...dbSettings };
}

/**
 * Python ConfigGeneralSettings 字段名白名单（proxy/_types.py:2136-2293），
 * /config/field/update 与 /config/field/delete 校验 field_name 合法性用。
 */
export const CONFIG_GENERAL_SETTINGS_FIELD_NAMES: ReadonlySet<string> = new Set([
	"completion_model",
	"key_management_system",
	"use_google_kms",
	"use_azure_key_vault",
	"master_key",
	"database_url",
	"database_connection_pool_limit",
	"database_connection_timeout",
	"database_type",
	"database_args",
	"otel",
	"custom_auth",
	"max_parallel_requests",
	"global_max_parallel_requests",
	"max_request_size_mb",
	"max_response_size_mb",
	"infer_model_from_keys",
	"background_health_checks",
	"health_check_interval",
	"health_check_concurrency",
	"alerting",
	"alert_types",
	"alert_to_webhook_url",
	"alerting_args",
	"alerting_threshold",
	"ui_access_mode",
	"allowed_routes",
	"reject_clientside_metadata_tags",
	"enable_public_model_hub",
	"pass_through_endpoints",
	"user_header_name",
	"user_header_mappings",
	"supported_db_objects",
	"user_mcp_management_mode",
	"store_prompts_in_spend_logs",
	"store_upstream_logs_in_spend_logs",
	"maximum_spend_logs_retention_period",
	"mcp_internal_ip_ranges",
	"mcp_trusted_proxy_ranges",
	"store_model_in_db",
	"forward_client_headers_to_llm_api",
	"mcp_required_fields",
	"websearch_override_target_model",
]);

/**
 * /config/field/update 与 /config/field/delete 请求体（对齐 Python ConfigFieldUpdate /
 * ConfigFieldDelete，proxy/_types.py:2081-2091）。
 */
export interface ConfigFieldRequestBody {
	/** 要更新的字段名。 */
	readonly field_name?: unknown;
	/** 该字段的新值。 */
	readonly field_value?: unknown;
	/** 字段所属的配置段。 */
	readonly config_type?: unknown;
}

/**
 * 校验 /config/field/* 请求体，返回合法的 field_name。
 * 缺字段 → 422 FastAPI 风格；config_type 非 "general_settings" → 422 literal_error；
 * field_name 不在 ConfigGeneralSettings 白名单 → 400 {detail:{error}}（对齐 Python HTTPException）。
 * @param body - 请求体
 * @throws ApiError 422（缺字段/非法 config_type）或 400（非法 field_name）
 */
export function parseConfigFieldRequest(body: ConfigFieldRequestBody): string {
	if (typeof body.field_name !== "string" || body.field_name.length === 0) {
		throw ApiError.unprocessableEntity([{ loc: ["body", "field_name"], msg: "Field required", type: "missing" }]);
	}
	if (body.config_type === undefined) {
		throw ApiError.unprocessableEntity([{ loc: ["body", "config_type"], msg: "Field required", type: "missing" }]);
	}
	if (body.config_type !== "general_settings") {
		throw ApiError.unprocessableEntity([
			{ loc: ["body", "config_type"], msg: "Input should be 'general_settings'", type: "literal_error" },
		]);
	}
	if (!CONFIG_GENERAL_SETTINGS_FIELD_NAMES.has(body.field_name)) {
		throw ApiError.httpException(HTTP_STATUS.BAD_REQUEST, { error: `Invalid field=${body.field_name} passed in.` });
	}
	return body.field_name;
}

/**
 * WebUI 启动偏好响应，供 dashboard 在登录前后读取默认 UI 配置。
 * @see https://github.com/BerriAI/litellm/blob/main/ui/litellm-dashboard/src/components/networking.tsx
 */
export interface UiSettingsResponse {
	/** 已保存的 UI 偏好值。 */
	readonly values: Record<string, unknown>;
	/** 前端渲染这些偏好项所需的字段说明。 */
	readonly field_schema: {
		readonly description: string;
		readonly properties: Record<
			string,
			{
				readonly description: string;
				readonly type: string;
				/** array 类型字段的元素 schema（对齐 Python field_schema，如 enabled_ui_pages_internal_users.items） */
				readonly items?: { readonly type: string };
			}
		>;
	};
}
/** SSO 模式下 dashboard 启动时读取的 UI 配置。 */
export interface SsoUiSettingsResponse {
	/** Dashboard 对外可访问的基础 URL。取不到时为 null。 */
	readonly PROXY_BASE_URL: string | null;
	/** 退出登录后跳转的地址。取不到时为 null。 */
	readonly PROXY_LOGOUT_URL: string | null;
	/** API 文档链接前缀。取不到时为 null。 */
	readonly LITELLM_UI_API_DOC_BASE_URL: string | null;
	/** 是否默认禁用新团队。 */
	readonly DEFAULT_TEAM_DISABLED: boolean;
	/** 是否启用 SSO 登录。 */
	readonly SSO_ENABLED: boolean;
	/** 花费日志页每次展示的行数。 */
	readonly NUM_SPEND_LOGS_ROWS: number;
	/** 是否关闭开销大的统计查询。 */
	readonly DISABLE_EXPENSIVE_DB_QUERIES: boolean;
}

/**
 * 表单字段类型（对齐 WebUI CredentialField.field_type）
 * - TEXT: 单行文本输入
 * - PASSWORD: 密码输入，UI 隐藏明文
 * - SELECT: 下拉选择（options 必填）
 * - UPLOAD: 文件上传
 * - TEXTAREA: 多行文本输入
 * @see https://github.com/BerriAI/litellm/blob/main/ui/litellm-dashboard/src/components/networking.tsx CredentialField
 */
export enum CredentialFieldType {
	TEXT = "text",
	PASSWORD = "password",
	SELECT = "select",
	UPLOAD = "upload",
	TEXTAREA = "textarea",
}

/**
 * `/config/list` general_settings 字段类型（对齐 Python LiteLLM
 * `litellm/proxy/proxy_server.py::get_config_list` 返回的 `field_type` 字符串）。
 * 字符串值需与 WebUI `useProxyConfig` 直接渲染的 `field_type` 字面量一致，
 * 因此保持 PascalCase 字面量（"Integer" / "Boolean" / "String" / "List" / "PydanticModel"），
 * 不可改为 lowercase。
 * - INTEGER: 整型配置（如 max_parallel_requests、max_request_size_mb）
 * - BOOLEAN: 布尔配置（如 store_model_in_db、always_include_stream_usage）
 * - STRING: 字符串配置（如 maximum_spend_logs_retention_period）
 * - LIST: 列表配置（如 mcp_internal_ip_ranges）
 * - PYDANTIC_MODEL: 复杂结构配置（如 pass_through_endpoints）
 * @see https://github.com/BerriAI/litellm/blob/main/litellm/proxy/proxy_server.py get_config_list
 */

/**
 * Provider 凭据字段元数据：WebUI 用它渲染 Add Model / Credentials 表单。
 * @see https://github.com/BerriAI/litellm/blob/main/ui/litellm-dashboard/src/components/networking.tsx ProviderCreateInfo
 */
export interface ProviderCredentialFieldMetadata {
	/** 该维度上的实体标识。 */
	readonly key: string;
	/** 展示名。 */
	readonly label: string;
	/** 输入框占位提示。取不到时为 null。 */
	readonly placeholder?: string | null;
	/** 悬停说明。取不到时为 null。 */
	readonly tooltip?: string | null;
	/** 是否必填。 */
	readonly required?: boolean;
	/** 输入控件类型。 */
	readonly field_type?: CredentialFieldType;
	/** 枚举字段的可选值。取不到时为 null。 */
	readonly options?: string[] | null;
	/** 默认值。取不到时为 null。 */
	readonly default_value?: string | null;
}

/**
 * Provider 创建表单描述，返回给 WebUI provider 字段发现接口。
 * @see https://github.com/BerriAI/litellm/blob/main/ui/litellm-dashboard/src/components/networking.tsx ProviderCreateInfo
 */
export interface ProviderCreateInfo {
	/** provider 标识。 */
	readonly provider: string;
	/** 界面上显示的 provider 名。 */
	readonly provider_display_name: string;
	/** 对应的 LiteLLM 内部 provider 名。 */
	readonly litellm_provider: string;
	/** 新建部署时模型输入框的占位提示。取不到时为 null。 */
	readonly default_model_placeholder?: string | null;
	/** 该 provider 需要填写的凭据字段。 */
	readonly credential_fields: ProviderCredentialFieldMetadata[];
}

/**
 * Provider 凭据字段清单（与 Python `litellm/proxy/public_endpoints/provider_create_fields.json`
 * 同数据，109 个 provider），经 /public/providers/fields 返回。
 * JSON 中 field_type 为字符串字面量，与 CredentialFieldType 值一致，此处断言为枚举类型。
 */
export const PROVIDER_CREATE_FIELDS: readonly ProviderCreateInfo[] = [
	...(providerCreateFieldsJson as unknown as ProviderCreateInfo[]),
	...Object.entries(SUBSCRIPTION_PROVIDERS).map(([slug, info]) => ({
		provider: info.name,
		provider_display_name: info.name,
		litellm_provider: slug,
		default_model_placeholder: "Select a model from your subscription",
		credential_fields: [],
	})),
];

/**
 * /active/callbacks 响应（对齐 Python active_callbacks，
 * litellm/proxy/health_endpoints/_health_endpoints.py:1184-1260）。
 * Python 各 litellm.* 列表元素为回调对象的 str()；TS 端回调以配置名表示。
 */
export interface ActiveCallbacksResponse {
	/** 当前启用的告警渠道。 */
	readonly alerting: string;
	/** 配置里的回调列表。 */
	readonly "litellm.callbacks": readonly string[];
	/** 输入阶段的回调。 */
	readonly "litellm.input_callback": readonly string[];
	/** 失败时的回调。 */
	readonly "litellm.failure_callback": readonly string[];
	/** 成功时的同步回调。 */
	readonly "litellm.success_callback": readonly string[];
	/** 成功时的异步回调。 */
	readonly "litellm._async_success_callback": readonly string[];
	/** 失败时的异步回调。 */
	readonly "litellm._async_failure_callback": readonly string[];
	/** 输入阶段的异步回调。 */
	readonly "litellm._async_input_callback": readonly string[];
	/** LiteLLM 认识的全部回调名。 */
	readonly all_litellm_callbacks: readonly string[];
	/** 回调总数。 */
	readonly num_callbacks: number;
	/** 告警渠道数。 */
	readonly num_alerting: number;
	/** 请求超时秒数。 */
	readonly "litellm.request_timeout": number;
}

/**
 * 从原始配置块提取字符串数组字段（缺省/非数组时返回空数组）
 * @param record
 * @param fieldName
 */
export function pickStringArray(record: Record<string, unknown>, fieldName: string): string[] {
	const value = record[fieldName];
	if (!Array.isArray(value)) {
		return [];
	}
	return value.filter((item): item is string => typeof item === "string");
}

/**
 * Python str(value) 风格的 alerting 渲染：
 * 未配置 → "None"；字符串列表 → "['a', 'b']"（Python list repr，单引号）。
 * @param alerting - general_settings.alerting 原始值
 */
export function renderAlertingRepr(alerting: unknown): string {
	if (alerting === undefined || alerting === null) {
		return "None";
	}
	if (Array.isArray(alerting)) {
		const items = alerting.map((item) => `'${String(item)}'`).join(", ");
		return `[${items}]`;
	}
	return String(alerting);
}

/**
 * 构造 /active/callbacks 响应。
 * Python 的 _async_* 列表为运行时注册的异步回调对象；TS 端回调全部异步执行，
 * 故 _async_* 列表镜像对应配置名（保持与 Python 相同的"配置名出现于 sync+async 列表"语义）。
 * @param config - 服务配置
 */
export function buildActiveCallbacksResponse(config: ServiceConfig): ActiveCallbacksResponse {
	const litellmSettings = config.litellmSettingsRaw ?? {};
	const callbacks = pickStringArray(litellmSettings, "callbacks");
	const inputCallbacks = pickStringArray(litellmSettings, "input_callback");
	const failureCallbacks = pickStringArray(litellmSettings, "failure_callback");
	const successCallbacks = pickStringArray(litellmSettings, "success_callback");
	const asyncSuccessCallbacks = [...successCallbacks];
	const asyncFailureCallbacks = [...failureCallbacks];
	const asyncInputCallbacks = [...inputCallbacks];
	const allCallbacks = [
		...callbacks,
		...inputCallbacks,
		...failureCallbacks,
		...successCallbacks,
		...asyncSuccessCallbacks,
		...asyncFailureCallbacks,
		...asyncInputCallbacks,
	];
	const alerting = config.generalSettingsRaw?.alerting;
	return {
		alerting: renderAlertingRepr(alerting),
		"litellm.callbacks": callbacks,
		"litellm.input_callback": inputCallbacks,
		"litellm.failure_callback": failureCallbacks,
		"litellm.success_callback": successCallbacks,
		"litellm._async_success_callback": asyncSuccessCallbacks,
		"litellm._async_failure_callback": asyncFailureCallbacks,
		"litellm._async_input_callback": asyncInputCallbacks,
		all_litellm_callbacks: allCallbacks,
		num_callbacks: allCallbacks.length,
		num_alerting: Array.isArray(alerting) ? alerting.length : 0,
		// Python litellm.request_timeout 单位为秒；TS requestTimeoutMs 单位为毫秒
		"litellm.request_timeout": config.litellmSettings.requestTimeoutMs / 1000,
	};
}
/** UI 偏好字段的默认值与说明，直接决定设置页渲染哪些开关。 */
export const UI_SETTINGS_FIELD_SCHEMA: UiSettingsResponse["field_schema"] = {
	description: "Configuration for UI-specific flags",
	properties: {
		disable_model_add_for_internal_users: {
			description: "If true, internal users cannot add models from the UI",
			type: "boolean",
		},
		disable_team_admin_delete_team_user: {
			description:
				"Prevents Team Admins from deleting users from the teams they manage. Useful for SCIM provisioning where team membership is defined externally.",
			type: "boolean",
		},
		enabled_ui_pages_internal_users: {
			description:
				"List of page keys that internal users (non-admins) can see in the UI sidebar. If not set, all pages are visible based on role permissions.",
			type: "array",
			items: { type: "string" },
		},
		require_auth_for_public_ai_hub: {
			description: "If true, requires authentication for accessing the public AI Hub.",
			type: "boolean",
		},
		forward_client_headers_to_llm_api: {
			description:
				"If enabled, forwards client headers (e.g. Authorization) to the LLM API. Required for Claude Code with Max subscription.",
			type: "boolean",
		},
		enable_projects_ui: {
			description: "If enabled, shows the Projects feature in the UI sidebar and the project field in key management.",
			type: "boolean",
		},
		disable_agents_for_internal_users: {
			description: "If true, internal users cannot access agent management endpoints or the Agents page in the UI.",
			type: "boolean",
		},
		allow_agents_for_team_admins: {
			description:
				"If true, team admins are exempt from the agents disable restriction (only takes effect when disable_agents_for_internal_users is true).",
			type: "boolean",
		},
		disable_vector_stores_for_internal_users: {
			description: "If true, internal users cannot access vector store management endpoints or the Vector Stores page in the UI.",
			type: "boolean",
		},
		allow_vector_stores_for_team_admins: {
			description:
				"If true, team admins are exempt from the vector stores disable restriction (only takes effect when disable_vector_stores_for_internal_users is true).",
			type: "boolean",
		},
		scope_user_search_to_org: {
			description:
				"If enabled, the user search endpoint (/user/filter/ui) restricts results by organization. When off, any authenticated user can search all users.",
			type: "boolean",
		},
		disable_custom_api_keys: {
			description: "If true, users cannot specify custom key values. All keys must be auto-generated.",
			type: "boolean",
		},
	},
};
/** 构造 /get/ui_settings 的默认响应。 */
export function makeUiSettingsResponse(): UiSettingsResponse {
	return {
		values: {
			disable_model_add_for_internal_users: false,
			disable_team_admin_delete_team_user: false,
			enabled_ui_pages_internal_users: null,
			require_auth_for_public_ai_hub: false,
			forward_client_headers_to_llm_api: false,
			enable_projects_ui: false,
			disable_agents_for_internal_users: false,
			allow_agents_for_team_admins: false,
			disable_vector_stores_for_internal_users: false,
			allow_vector_stores_for_team_admins: false,
			scope_user_search_to_org: false,
			disable_custom_api_keys: false,
		},
		field_schema: UI_SETTINGS_FIELD_SCHEMA,
	};
}
/** 构造 /sso/get/ui_settings 的响应，取值全部来自环境变量。 */
export function makeSsoUiSettingsResponse(): SsoUiSettingsResponse {
	return {
		PROXY_BASE_URL: process.env.PROXY_BASE_URL ?? null,
		PROXY_LOGOUT_URL: process.env.PROXY_LOGOUT_URL ?? null,
		LITELLM_UI_API_DOC_BASE_URL: process.env.LITELLM_UI_API_DOC_BASE_URL ?? null,
		DEFAULT_TEAM_DISABLED: process.env.PROXY_DEFAULT_TEAM_DISABLED?.toLowerCase() === "true",
		SSO_ENABLED: false,
		NUM_SPEND_LOGS_ROWS: 0,
		DISABLE_EXPENSIVE_DB_QUERIES: false,
	};
}
