/** 同屏对照最多三列：再多就必须横向滚动，价格和健康状态无法在同一视野里比较。 */
export const MAX_COMPARE_DEPLOYMENTS = 3;

export interface CompareSelection {
	ids: string[];
	/** 超出上限时被拒绝的部署；按钮据此提示原因而不是静默失败。 */
	rejected: boolean;
}

/**
 * 对照选择只有两个动作：加入或移出。达到上限后再点新的部署要原样返回，
 * 让调用方保持既有选择并提示上限，而不是悄悄顶掉最早选中的一列。
 */
export function toggleCompareSelection(selected: readonly string[], id: string): CompareSelection {
	if (selected.includes(id)) return { ids: selected.filter((value) => value !== id), rejected: false };
	if (selected.length >= MAX_COMPARE_DEPLOYMENTS) return { ids: [...selected], rejected: true };
	return { ids: [...selected, id], rejected: false };
}

/** 对照至少两列才有意义；一列只是把详情重复一遍。 */
export function compareReady(selected: readonly string[]): boolean {
	return selected.length >= 2;
}
