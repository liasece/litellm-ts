import type { ModelHealthStatus, DisplayProxyModel } from "../support/ModelModels";
import { modelString } from "../support/ModelModels";

/**
 * 健康状态在列表里出现四种值：检查通过、检查失败、检查中，以及从未检查或后端只给出 unknown。
 * 筛选器需要稳定的桶，否则 “none” 和 “unknown” 会各自变成一个几乎没人会选的选项。
 */
export type ModelHealthBucket = "healthy" | "unhealthy" | "checking" | "unknown";
export type ModelHealthFilter = "all" | ModelHealthBucket;

export function healthBucket(status?: ModelHealthStatus["status"]): ModelHealthBucket {
	if (status === "healthy" || status === "unhealthy" || status === "checking") return status;
	return "unknown";
}

export function matchesHealthFilter(status: ModelHealthStatus["status"] | undefined, filter: ModelHealthFilter): boolean {
	return filter === "all" || healthBucket(status) === filter;
}

export interface ModelHealthCounts extends Record<ModelHealthBucket, number> {
	total: number;
}

/** 计数只覆盖当前分页已加载的行；健康状态本来就来自运行态，没有服务端筛选口径。 */
export function countHealthBuckets(
	models: readonly DisplayProxyModel[],
	statuses: Readonly<Record<string, ModelHealthStatus>>,
): ModelHealthCounts {
	const counts: ModelHealthCounts = { healthy: 0, unhealthy: 0, checking: 0, unknown: 0, total: models.length };
	for (const model of models) {
		const state = statuses[modelString(model.model_info.id)];
		counts[state?.loading ? "checking" : healthBucket(state?.status)] += 1;
	}
	return counts;
}
