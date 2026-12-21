import { t } from "@/features/platform/i18n/Locale";
import { objectAlias } from "./AliasResolutionLogic";
import { modelFallbackEntry, renameModelFallbacks, updateModelFallbacks } from "./ModelFallbackLogic";
import { modelRecord, modelString, type DisplayProxyModel, type ProxyModel } from "../support/ModelModels";
import {
	DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
	getModelGroupAliasAllocation,
	getModelGroupAliasExtraNames,
	getModelGroupAliasMaxParallelRequests,
	type ModelGroupAliases,
	type ModelGroupAliasAllocation,
	type ModelGroupAliasValue,
	type ModelGroupAliasWindow,
} from "./ModelGroupAliasLogic";

/**
 * 编辑中的别名。
 *
 * 存储形态有字符串、数组、对象三种写法，界面只面对这一份草稿：单目标、目标顺序、
 * 递归开关和时段都能在一处表达，保存时再折回最紧凑的存储形态。
 */
export interface ModelAliasDraft {
	name: string;
	/** 该记录额外的公开名字；主名字始终是 `name`，这里不重复保存。 */
	names: string[];
	/** 有顺序的目标：首项是主目标，其余是失败后的同级候选。 */
	targets: string[];
	/** 目标失败后是否继续目标自身的 fallback。 */
	recurse: boolean;
	/** 多个等价目标之间的分配规则；`ordered` 是历史行为。 */
	allocation: ModelGroupAliasAllocation;
	/** 同一公开别名同时在途的请求上限；null 表示不限制。 */
	maxParallelRequests?: number | null;
	timezone: string;
	schedule: ModelGroupAliasWindow[];
	/**
	 * 这个别名失败后改投的目标，存在 `router_settings.fallbacks[别名]`，与别名自己的目标分开。
	 * 空数组表示没有这条回退链；保存时由 `aliasEditorRouterSettings` 写回。
	 */
	fallbackTargets: string[];
	/** 回退链的目标失败后是否继续目标自身的链；缺省允许递归。 */
	fallbackRecurse: boolean;
}

/** 时段使用的默认时区；没有时段时该值不落盘。 */
export const DEFAULT_ALIAS_TIMEZONE = "Asia/Shanghai";

/** 从任意存储形态读出有序目标，空别名留一个空行供编辑。 */
export function aliasDraftTargets(value: ModelGroupAliasValue | undefined): string[] {
	if (value === undefined) return [""];
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.length ? [...value] : [""];
	const declared = value.targets ?? (value.model === undefined ? [] : [value.model]);
	return declared.length ? [...declared] : [""];
}

/**
 * 把已存储的别名读成草稿；新增别名时传 undefined。
 *
 * 回退链不在别名字段里，而是 `router_settings.fallbacks[别名]`，所以调用方要把当前
 * router_settings 传进来才能读出这条链；不传时回退链按空处理，只影响界面显示，
 * 保存片段只动这条别名自己的键，不会误删别人的链。
 * @param name - 别名主名字
 * @param value - 已存储的别名值
 * @param routerSettings - 当前 router_settings，用于读取该别名的回退链
 */
export function aliasDraft(name: string, value?: ModelGroupAliasValue, routerSettings?: unknown): ModelAliasDraft {
	const config = objectAlias(value);
	const fallback = name ? modelFallbackEntry(routerSettings, name) : undefined;
	return {
		name,
		names: getModelGroupAliasExtraNames(value),
		targets: aliasDraftTargets(value),
		recurse: config?.recurse !== false,
		allocation: getModelGroupAliasAllocation(value),
		maxParallelRequests: getModelGroupAliasMaxParallelRequests(value) ?? null,
		timezone: config?.timezone ?? DEFAULT_ALIAS_TIMEZONE,
		schedule: config?.schedule?.map((window) => ({ ...window })) ?? [],
		fallbackTargets: fallback ? [...fallback.targets] : [],
		fallbackRecurse: fallback ? fallback.recurse : true,
	};
}

/**
 * 保存一条别名时要写回的 router_settings 片段。
 *
 * 回退链存在 `router_settings.fallbacks[别名]`，是独立配置面：路由按这个键精确查找，
 * 别名自己的目标列表只负责「失败后换哪个同级候选」，两者不能合并。这里只产出本次要改的
 * 两个面——别名表与回退链条目——不带上 routing_strategy 等其它键，/config/update 深合并
 * 时会保留未携带的键。改名时先把旧键的回退链迁到新键，再写入编辑后的链，避免留下悬空链。
 * @param currentRouterSettings - 当前生效的 router_settings，用于读取现有回退链
 * @param updatedAliases - 合并了本草稿的完整别名表
 * @param draft - 编辑结果
 * @param originalName - 编辑前的名字；新增别名时为 null
 */
export function aliasEditorRouterSettings(
	currentRouterSettings: unknown,
	updatedAliases: ModelGroupAliases,
	draft: ModelAliasDraft,
	originalName: string | null,
): Record<string, unknown> {
	const name = draft.name.trim();
	let router = modelRecord(currentRouterSettings);
	if (originalName !== null && originalName !== name) {
		router = renameModelFallbacks(router, originalName, name);
	}
	let fallbacks: unknown[] = Array.isArray(router.fallbacks) ? router.fallbacks : [];
	if (name) {
		fallbacks = (updateModelFallbacks(router, name, draft.fallbackTargets, draft.fallbackRecurse).fallbacks as unknown[]) ?? [];
	}
	return { model_group_alias: updatedAliases, fallbacks };
}

/**
 * 把草稿折回存储形态。
 *
 * 单项目标且未关闭递归、使用默认分配规则、没有时段时仍写字符串，保持既有配置的可读形态；
 * 其余情况写对象，因为旧形态既表达不了多个同级目标，也表达不了 recurse。
 * 原条目上的其它字段（hidden 等）原样保留。
 * @param draft - 编辑结果
 * @param original - 被编辑的原始值，用于保留草稿不表达的保护性字段
 */
export function aliasValueFromDraft(draft: ModelAliasDraft, original?: ModelGroupAliasValue): ModelGroupAliasValue {
	const values = draft.targets.map((target) => target.trim()).filter(Boolean);
	const rest: Record<string, unknown> = { ...objectAlias(original) };
	delete rest["model"];
	delete rest["targets"];
	delete rest["names"];
	delete rest["schedule"];
	delete rest["timezone"];
	delete rest["allocation"];
	delete rest["max_parallel_requests"];
	if (draft.recurse) delete rest["recurse"];
	else rest["recurse"] = false;
	if (draft.allocation !== DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION) rest["allocation"] = draft.allocation;
	if (draft.maxParallelRequests !== undefined && draft.maxParallelRequests !== null) {
		rest["max_parallel_requests"] = draft.maxParallelRequests;
	}
	const names = draft.names.map((extra) => extra.trim()).filter(Boolean);
	if (names.length) rest["names"] = names;
	if (draft.schedule.length) {
		return {
			...rest,
			targets: values,
			timezone: draft.timezone.trim(),
			schedule: draft.schedule.map((window) => ({ ...window, model: window.model.trim() })),
		} as ModelGroupAliasValue;
	}
	if (values.length === 1 && Object.keys(rest).length === 0) return values[0]!;
	return { ...rest, targets: values } as ModelGroupAliasValue;
}

/**
 * 把一个带 Model Override 的模型转成别名的初始草稿。
 *
 * 别名沿用模型自身的公共名，主目标就是当前的 override 目标：请求的落点不变，
 * 只是从「模型上的强制改投」变成「路由层的别名」。
 * @param model - 待转换的模型部署
 */
export function conversionAliasDraft(model: DisplayProxyModel, routerSettings?: unknown): ModelAliasDraft {
	const target = modelString(model.model_info.override_model_name);
	const fallback = modelFallbackEntry(routerSettings, model.model_name);
	return {
		name: model.model_name,
		names: [],
		targets: [target],
		recurse: true,
		allocation: DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
		maxParallelRequests: null,
		timezone: DEFAULT_ALIAS_TIMEZONE,
		schedule: [],
		fallbackTargets: fallback ? [...fallback.targets] : [],
		fallbackRecurse: fallback ? fallback.recurse : true,
	};
}

/** 别名可选的目标：可路由模型与已有别名（含其它别名声明过的目标）。 */
export function aliasTargetNames(models: readonly string[], aliases: ModelGroupAliases): string[] {
	const values = new Set<string>();
	for (const model of models) if (model) values.add(model);
	for (const [name, value] of Object.entries(aliases)) {
		values.add(name);
		for (const extra of getModelGroupAliasExtraNames(value)) if (extra) values.add(extra);
		for (const target of aliasDraftTargets(value)) if (target) values.add(target);
	}
	return [...values].sort();
}

/**
 * 写入草稿后的完整别名表。
 *
 * 接口写的是整张表而不是单条补丁，所以先按当前线上内容重建：保留别人的条目和顺序，
 * 只替换本条；改名时旧名字被移除，避免留下指向旧名的重复配置。
 * @param aliases - 当前生效的别名表
 * @param draft - 编辑结果
 * @param originalName - 编辑前的名字；新增别名时为 null
 */
export function mergeAliasDraft(aliases: ModelGroupAliases, draft: ModelAliasDraft, originalName: string | null = null): ModelGroupAliases {
	const name = draft.name.trim();
	const value = aliasValueFromDraft(draft, originalName === null ? undefined : aliases[originalName]);
	const result: ModelGroupAliases = {};
	let placed = false;
	for (const [key, entry] of Object.entries(aliases)) {
		if (key === name || key === originalName) {
			if (!placed) {
				result[name] = value;
				placed = true;
			}
			continue;
		}
		result[key] = entry;
	}
	if (!placed) result[name] = value;
	return result;
}

/**
 * 草稿里能提前判定的错误；环、时区、时段重叠等结构问题交给保存前的整表校验。
 * @param draft - 编辑结果
 * @param aliases - 当前生效的别名表
 * @param originalName - 编辑前的名字；新增别名时为 null
 */
export function aliasDraftError(draft: ModelAliasDraft, aliases: ModelGroupAliases, originalName: string | null = null): string | null {
	const name = draft.name.trim();
	if (!name) return t("Alias name is required");
	const names = draft.names.map((extra) => extra.trim()).filter(Boolean);
	const publicNames = [name, ...names];
	const seen = new Set<string>();
	for (const publicName of publicNames) {
		if (seen.has(publicName)) {
			return `The name "${publicName}" appears more than once.`;
		}
		seen.add(publicName);
	}
	const taken = new Set<string>();
	for (const [key, value] of Object.entries(aliases)) {
		// 正在编辑的记录会被整条替换，它自己的主名字和附加名字不参与冲突判断。
		if (key === originalName) continue;
		taken.add(key);
		for (const extra of getModelGroupAliasExtraNames(value)) taken.add(extra);
	}
	for (const publicName of publicNames) {
		if (taken.has(publicName)) {
			return `An alias named "${publicName}" already exists. Choose a different name.`;
		}
	}
	const values = draft.targets.map((target) => target.trim()).filter(Boolean);
	if (!values.length) return t("At least one target is required");
	if (values.some((target) => publicNames.includes(target))) return "An alias cannot target itself";
	if (
		draft.maxParallelRequests !== undefined &&
		draft.maxParallelRequests !== null &&
		(!Number.isInteger(draft.maxParallelRequests) || draft.maxParallelRequests <= 0)
	) {
		return t("Max concurrent requests must be a positive integer");
	}
	return null;
}

/**
 * 同一公共名下的全部部署 id。
 *
 * Model Override 按模型组建模（同组部署必须一致），而别名也以公共名为键。只删一行会
 * 让剩余部署继续按 override 改投，新别名因此永远不生效，所以转换以整个模型组为单位。
 * @param rows - 该公共名对应的部署（由接口按名字取全，不能用列表当前页代替）
 * @param modelName - 公共模型名
 */
export function modelGroupDeploymentIds(rows: readonly ProxyModel[], modelName: string): string[] {
	return rows
		.filter((row) => row.model_name === modelName)
		.map((row) => modelString(row.model_info.id))
		.filter(Boolean);
}
