/**
 * `/codex-api/v1` 的默认模型别名配置。
 *
 * Codex 旧会话保存的是 Codex 自己的模型 slug（如 `gpt-6.3-astra`）；当提供方换成
 * 本网关后，这些 slug 不在路由模型表里就会在客户端解析失败。这里为全部 Codex
 * 默认模型单独保存一份“slug -> 路由模型”映射，既不动全局 model_group_alias 的
 * 权限单元，也不用把几十个别名塞进每个虚拟密钥的白名单。映射值仍指向普通模型组，
 * 路由、计费、fallback 与健康检查照常由 Router 执行。
 */

import codexDefaultModels from "../../data/codex_default_models.json";

/** Codex 默认模型条目；能力字段不从这里取，实际能力由承接请求的部署决定。 */
export interface CodexDefaultModel {
	/** Codex 默认模型 slug。 */
	readonly slug: string;
	/** Codex 官方显示名。 */
	readonly display_name: string;
	/** Codex 官方说明。 */
	readonly description: string;
	/** Codex 客户端目录里的可见性。 */
	readonly visibility: "list" | "hide";
	/** Codex 官方排序键，数字越小越靠前。 */
	readonly priority: number;
}

/** 随包冻结的 Codex 默认模型快照。更新 Codex 版本时按数据文件说明同步。 */
export const CODEX_DEFAULT_MODELS: readonly CodexDefaultModel[] = codexDefaultModels.models as readonly CodexDefaultModel[];
export const CODEX_DEFAULT_MODEL_VERSION: string = codexDefaultModels.codex_version;

const DEFAULT_MODEL_BY_SLUG = new Map(CODEX_DEFAULT_MODELS.map((model) => [model.slug, model]));

/**
 * `/codex-api/v1` 的完整别名配置，持久化在 `general_settings.codex_api`。
 * `default_model` 是未单独覆盖的默认模型目标；省略表示未配置的 slug 回落到
 * 同名路由模型（若存在），否则不在目录中暴露。
 */
export interface CodexApiSettings {
	/** 未单独覆盖的 Codex slug 的默认目标；省略表示没有默认兜底。 */
	readonly default_model?: string;
	/** Codex 默认 slug 到实际路由模型组/公开别名的覆盖。 */
	readonly aliases: Readonly<Record<string, string>>;
}

/**
 * 判断一个名字是否是 Codex 默认模型 slug。
 * @param slug - 待判断的模型名
 */
export function isCodexDefaultModel(slug: string): boolean {
	return DEFAULT_MODEL_BY_SLUG.has(slug);
}

/**
 * 读取默认模型元信息。
 * @param slug - Codex 默认模型 slug
 * @returns 已知时返回目录项，未知时返回 undefined
 */
export function codexDefaultModelFor(slug: string): CodexDefaultModel | undefined {
	return DEFAULT_MODEL_BY_SLUG.get(slug);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * 从 `general_settings` 读取配置。运行时读取对坏值宽容（忽略非字符串项），
 * 写入路径使用 {@link validateCodexApiSettings} 做严格校验。
 * @param generalSettings - `general_settings` 参数值
 */
export function readCodexApiSettings(generalSettings: Record<string, unknown> | null | undefined): CodexApiSettings {
	const raw = asRecord(generalSettings?.["codex_api"]);
	if (!raw) {
		return { aliases: {} };
	}
	const defaultModel = typeof raw["default_model"] === "string" && raw["default_model"].trim() ? raw["default_model"].trim() : undefined;
	const aliases: Record<string, string> = {};
	const rawAliases = asRecord(raw["aliases"]);
	if (rawAliases) {
		for (const [slug, target] of Object.entries(rawAliases)) {
			if (typeof target === "string" && target.trim()) {
				aliases[slug] = target.trim();
			}
		}
	}
	return { ...(defaultModel === undefined ? {} : { default_model: defaultModel }), aliases: aliases };
}

/**
 * 校验管理端提交的配置并归一化。
 * 所有目标必须是当前可路由的模型组或公开别名；Codex 默认 slug 之外的自定义 key
 * 拒绝，避免配置了一份客户端永远看不到的映射。
 * @param raw - 管理端提交的 body
 * @param isRoutable - 目标是否存在（Router.hasModel）
 * @throws {Error} 配置字段或目标模型不合法时抛出
 */
export function validateCodexApiSettings(raw: unknown, isRoutable: (model: string) => boolean): CodexApiSettings {
	const body = asRecord(raw);
	if (!body) {
		throw new Error("Codex API configuration must be an object");
	}
	for (const key of Object.keys(body)) {
		if (key !== "default_model" && key !== "aliases") {
			throw new Error(`Unknown Codex API configuration field: ${key}`);
		}
	}
	let defaultModel: string | undefined;
	if (body["default_model"] !== undefined && body["default_model"] !== null && body["default_model"] !== "") {
		if (typeof body["default_model"] !== "string") {
			throw new Error("Codex API default_model must be a string");
		}
		defaultModel = body["default_model"].trim();
		if (!defaultModel) {
			defaultModel = undefined;
		} else if (!isRoutable(defaultModel)) {
			throw new Error(`Codex API target model does not exist: ${defaultModel}`);
		}
	}
	const aliasesInput = body["aliases"] ?? {};
	const aliasesRecord = asRecord(aliasesInput);
	if (!aliasesRecord) {
		throw new Error("Codex API aliases must be an object");
	}
	const aliases: Record<string, string> = {};
	for (const [slug, targetValue] of Object.entries(aliasesRecord)) {
		if (!isCodexDefaultModel(slug)) {
			throw new Error(`Unknown Codex default model alias: ${slug}`);
		}
		if (typeof targetValue !== "string" || !targetValue.trim()) {
			throw new Error(`Codex API alias ${slug} must point to a non-empty model name`);
		}
		const target = targetValue.trim();
		if (!isRoutable(target)) {
			throw new Error(`Codex API target model does not exist: ${target}`);
		}
		aliases[slug] = target;
	}
	return { ...(defaultModel === undefined ? {} : { default_model: defaultModel }), aliases: aliases };
}

/**
 * `/codex-api/v1` 的默认模型别名映射：
 * 显式 alias > default_model > 同名路由模型。返回 undefined 表示这个默认 slug
 * 当前没有可用目标，目录中不应列为可用模型。
 * @param slug - Codex 默认模型 slug
 * @param settings - 当前配置
 * @param isRoutable - Router.hasModel
 */
export function codexApiTargetFor(slug: string, settings: CodexApiSettings, isRoutable: (model: string) => boolean): string | undefined {
	const explicit = settings.aliases[slug];
	if (explicit) {
		return isRoutable(explicit) ? explicit : undefined;
	}
	if (settings.default_model) {
		return isRoutable(settings.default_model) ? settings.default_model : undefined;
	}
	return isCodexDefaultModel(slug) && isRoutable(slug) ? slug : undefined;
}

/**
 * 把请求中的 Codex 默认 slug 换成实际路由模型。非默认模型（普通模型组名）
 * 原样透传，让 `/codex-api/v1` 也能直接使用普通入口，不用在两条 URL 间切换。
 * @param requested - 客户端请求体中的 model
 * @param settings - 当前配置
 * @param isRoutable - Router.hasModel
 * @throws {Error} Codex 默认 slug 没有配置可用目标时抛出
 */
export function resolveCodexRequestModel(requested: string, settings: CodexApiSettings, isRoutable: (model: string) => boolean): string {
	if (!isCodexDefaultModel(requested)) {
		return requested;
	}
	const target = codexApiTargetFor(requested, settings, isRoutable);
	if (!target) {
		throw new Error(`Codex model alias is not configured: ${requested}`);
	}
	return target;
}
