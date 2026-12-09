import { modelRecord } from "../support/ModelModels";

/** One model's fallback entry, normalized from either wire form. */
export interface ModelFallbackEntry {
	/** Targets tried in order after the primary model fails. */
	targets: string[];
	/** Whether a failed target may continue along its own fallback entry. */
	recurse: boolean;
}

/**
 * Read the entry stored for one model group, or undefined when it has none.
 *
 * `router_settings.fallbacks` 在 PY 兼容形态下是「对象数组」，同名键先出现者生效，
 * 与后端合并规则一致，避免界面展示和实际路由读到不同条目。
 * @param routerSettings - router_settings 段
 * @param modelName - 模型组名
 */
export function modelFallbackEntry(routerSettings: unknown, modelName: string): ModelFallbackEntry | undefined {
	const fallbacks = modelRecord(routerSettings)["fallbacks"];
	if (!Array.isArray(fallbacks)) return undefined;
	for (const entry of fallbacks) {
		const record = modelRecord(entry);
		if (!Object.prototype.hasOwnProperty.call(record, modelName)) continue;
		return normalizeEntry(record[modelName]);
	}
	return undefined;
}

function normalizeEntry(value: unknown): ModelFallbackEntry {
	if (Array.isArray(value)) {
		return { targets: value.filter((item): item is string => typeof item === "string"), recurse: true };
	}
	const record = modelRecord(value);
	const targets = Array.isArray(record["targets"]) ? record["targets"].filter((item): item is string => typeof item === "string") : [];
	return { targets, recurse: record["recurse"] !== false };
}

/**
 * Replace only this model's chain, preserving peer entries and their routing order.
 *
 * `recurse: false` 写成对象形态，让目标成为叶子；为 true 时仍写数组，保持旧配置紧凑。
 * @param current - 当前 router_settings（或整个回调响应）
 * @param modelName - 模型组名
 * @param selected - 有序 fallback 目标
 * @param recurse - 是否允许目标继续自身的链
 */
export function updateModelFallbacks(
	current: unknown,
	modelName: string,
	selected: readonly string[],
	recurse = true,
): Record<string, unknown> {
	const router = { ...modelRecord(current) };
	delete router.model_group_retry_policy;
	const existing: unknown[] = Array.isArray(router.fallbacks) ? router.fallbacks : [];
	const stored = selected.length === 0 ? null : recurse ? [...selected] : { targets: [...selected], recurse: false };
	let replaced = false;
	const merged = existing
		.map((entry) => {
			const next = { ...modelRecord(entry) };
			if (Object.prototype.hasOwnProperty.call(next, modelName)) {
				replaced = true;
				if (stored === null) delete next[modelName];
				else next[modelName] = stored;
			}
			return next;
		})
		.filter((entry) => Object.keys(entry).length > 0);
	if (!replaced && stored !== null) merged.push({ [modelName]: stored });
	return { ...router, fallbacks: merged };
}

/**
 * 把一段 fallback 配置里某个名字改成另一个名字，键与目标都重写，形态保持不变。
 *
 * 转成别名时旧公共名不再是部署，若 `router_settings.fallbacks` 里还有以它为键或目标的
 * 条目，就会变成悬空引用。这里按后端 `rewriteFallbackEntry` 的同一套语义改写：数组目标
 * 逐项替换，对象目标只改 `targets` 并保留 `recurse` 等字段。没有命中时原样返回。
 * @param current - 当前 router_settings（或整个回调响应）
 * @param from - 旧名字
 * @param to - 新名字
 */
export function renameModelFallbacks(current: unknown, from: string, to: string): Record<string, unknown> {
	const router = { ...modelRecord(current) };
	delete router.model_group_retry_policy;
	const existing: unknown[] = Array.isArray(router.fallbacks) ? router.fallbacks : [];
	const merged: Array<Record<string, unknown>> = existing.map((entry) => {
		const next: Record<string, unknown> = {};
		let changed = false;
		for (const [key, value] of Object.entries(modelRecord(entry))) {
			let nextKey = key;
			if (key === from) {
				nextKey = to;
				changed = true;
			}
			if (Array.isArray(value)) {
				const targets = value.map((target) => (target === from ? to : target));
				if (targets.some((target, index) => target !== value[index])) changed = true;
				next[nextKey] = targets;
			} else {
				const record = modelRecord(value);
				const targets = Array.isArray(record["targets"]) ? record["targets"] : undefined;
				if (targets === undefined) {
					next[nextKey] = value;
					continue;
				}
				const nextTargets = targets.map((target) => (target === from ? to : target));
				if (nextTargets.some((target, index) => target !== targets[index])) changed = true;
				next[nextKey] = { ...record, targets: nextTargets };
			}
		}
		return changed ? next : modelRecord(entry);
	});
	return { ...router, fallbacks: merged.filter((entry) => Object.keys(entry).length > 0) };
}
