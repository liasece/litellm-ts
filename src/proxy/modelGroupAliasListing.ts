/**
 * 模型列表里的别名行
 *
 * 别名是客户端可以直接请求的名字，所以管理面也要能看到它：只授了别名的密钥，
 * 列表里出现的正是自己真正能用的模型，而不是一堆自己调不到的底层模型名。
 *
 * 别名没有自己的费用、上下文窗口或能力，这些都属于它指向的那组部署。
 * 因此别名行不是凭空造出来的元信息，而是目标部署的一次浅拷贝：只把名字换成别名。
 * 这与上游 `_get_all_deployments(model_alias=...)` 的做法一致，也保证了
 * 「别名看起来和直接请求目标模型完全一样」这个可观察结果。
 *
 * 两个字段必须由这里改写，不能照抄目标部署：
 * - `model_info.id` 用别名本身，否则别名行和目标行的 id 相同，管理面的行 key、
 *   按 id 精确查询和详情抽屉都会串到同一行。
 * - `model_info.db_model` 固定 false，别名不是一条数据库模型记录，它的编辑入口是别名编辑器，
 *   不能让它继承目标的 `db_model: true` 而把模型编辑器指向一个不存在的模型 id。
 */

import type { Deployment } from "../types/router";
import type { ModelInfo } from "../types/config";
import type { ModelGroupAliasTargetGroup } from "../router/Router";

/** 能提供别名视图的最小能力。Router 实现了它；只注入 deployments 的测试实现不了，按「没有别名」处理。 */
export interface RouterAliasAccessor {
	/** 返回每条可列出别名及其解析到的部署；缺省表示该数据源不支持别名。 */
	getModelGroupAliasTargets?(): ModelGroupAliasTargetGroup[];
}

/**
 * 读取别名视图。实现缺失或读取失败都降级为「没有别名」：
 * 别名是列表的补充信息，不能因为它读不到就让整个模型列表报错。
 * @param routerOrAccessor - Router 或只提供 deployments 的访问器
 */
export function resolveAliasGroups(routerOrAccessor: RouterAliasAccessor | undefined): ModelGroupAliasTargetGroup[] {
	if (routerOrAccessor && typeof routerOrAccessor.getModelGroupAliasTargets === "function") {
		try {
			return routerOrAccessor.getModelGroupAliasTargets();
		} catch {
			return [];
		}
	}
	return [];
}

/**
 * 把一条别名投影成一个部署，供按部署构造元信息的既有代码直接复用。
 * @param group - 别名及其解析到的部署
 */
export function buildAliasDeployment(group: ModelGroupAliasTargetGroup): Deployment {
	const target = group.deployments[0]!;
	return {
		...target,
		model_name: group.alias,
		model_info: {
			...(target.model_info ?? {}),
			id: group.alias,
			db_model: false,
		} as ModelInfo,
	};
}

/**
 * 给 `/model_group/info` 的模型组行补充别名行。
 *
 * 别名行的内容就是目标模型组的行，只把 `model_group` 换成别名：两边的费用、上下文窗口、
 * 能力与 provider 完全一样，这正是「别名只是换了个名字」的含义。所以这里复制已经聚合好的行，
 * 而不是把别名的部署并进聚合——那样会把同一组部署的 tpm/rpm 重复累加。
 *
 * 目标模型组没有出现在结果里（目标部署全被过滤）时别名也不列出，
 * 否则会凭空多出一行没有任何费用与容量信息的模型组。
 * @template T - 模型组行元素类型；只要求带 `model_group`
 * @param rows - 已按模型组聚合好的行
 * @param aliasGroups - 别名及其解析到的部署
 */
export function appendModelGroupAliasRows<T extends { model_group: string }>(
	rows: readonly T[],
	aliasGroups: readonly ModelGroupAliasTargetGroup[],
): T[] {
	if (aliasGroups.length === 0) {
		return [...rows];
	}
	const listed = new Set(rows.map((row) => row.model_group));
	const appended: T[] = [];
	for (const group of aliasGroups) {
		if (group.hidden || listed.has(group.alias)) {
			continue;
		}
		const target = rows.find((row) => row.model_group === group.deployments[0]?.model_name);
		if (target === undefined) {
			continue;
		}
		listed.add(group.alias);
		appended.push({ ...target, model_group: group.alias });
	}
	return [...rows, ...appended];
}
