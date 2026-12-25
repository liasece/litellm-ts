export const FILTER_KEYS = {
	TEAM_ID: "Team ID",
	KEY_HASH: "Key Hash",
	REQUEST_ID: "Request ID",
	SESSION_ID: "Session ID",
	MODEL: "Model",
	USER_ID: "User ID",
	END_USER: "End User",
	STATUS: "Status",
	KEY_ALIAS: "Key Alias",
	ERROR_CODE: "Error Code",
	ERROR_MESSAGE: "Error Message",
} as const;

export type FilterKey = keyof typeof FILTER_KEYS;
export type LogsFilterKey = (typeof FILTER_KEYS)[FilterKey];
/** 支持多选的字段：同一字段可携带多个值，之间是「任一命中」。 */
export type MultiValueFilterKey = typeof FILTER_KEYS.MODEL;
/** 其余字段仍是单值文本。 */
export type ScalarFilterKey = Exclude<LogsFilterKey, MultiValueFilterKey>;

/**
 * 日志列表筛选状态。
 *
 * Model 是可多选字段，保存为部署 ID 数组；其余字段是单值文本。URL 与查询参数里
 * Model 用重复的 `model_id` 表达，后端按 `IN` 匹配。
 */
export type LogFilterState = {
	[K in LogsFilterKey]: K extends MultiValueFilterKey ? readonly string[] : string;
};

export function createEmptyLogFilters(): LogFilterState {
	return {
		[FILTER_KEYS.TEAM_ID]: "",
		[FILTER_KEYS.KEY_HASH]: "",
		[FILTER_KEYS.REQUEST_ID]: "",
		[FILTER_KEYS.SESSION_ID]: "",
		[FILTER_KEYS.MODEL]: [],
		[FILTER_KEYS.USER_ID]: "",
		[FILTER_KEYS.END_USER]: "",
		[FILTER_KEYS.STATUS]: "",
		[FILTER_KEYS.KEY_ALIAS]: "",
		[FILTER_KEYS.ERROR_CODE]: "",
		[FILTER_KEYS.ERROR_MESSAGE]: "",
	};
}

export function hasBackendLogFilters(filters: LogFilterState): boolean {
	return !!(
		filters[FILTER_KEYS.KEY_ALIAS] ||
		filters[FILTER_KEYS.KEY_HASH] ||
		filters[FILTER_KEYS.REQUEST_ID] ||
		filters[FILTER_KEYS.SESSION_ID] ||
		filters[FILTER_KEYS.USER_ID] ||
		filters[FILTER_KEYS.END_USER] ||
		filters[FILTER_KEYS.ERROR_CODE] ||
		filters[FILTER_KEYS.ERROR_MESSAGE] ||
		filters[FILTER_KEYS.MODEL].length
	);
}

export const LOG_ERROR_STATUSES: readonly string[] = ["failure", "aborted"];

/** 表头只提交当前列。缺席表示保留，显式空值表示清空，包括取消最后一个模型。 */
export function logColumnPatch(entries: readonly { key: string; value: string }[]): Partial<LogFilterState> {
	const patch: Partial<LogFilterState> = {};
	const models = new Set<string>();
	let touchesModels = false;
	for (const { key, value } of entries) {
		if (key === FILTER_KEYS.MODEL) {
			touchesModels = true;
			if (value) models.add(value);
		} else if (key !== "startTime") patch[key as ScalarFilterKey] = value;
	}
	if (touchesModels) patch[FILTER_KEYS.MODEL] = [...models];
	return patch;
}

/** 所有入口共用同一个约束，避免工具栏、移除标签或恢复链接后留下不可编辑的条件。 */
export function normalizeLogFilters(filters: LogFilterState): LogFilterState {
	if (/^sk-/i.test(filters[FILTER_KEYS.KEY_HASH].trim())) filters = { ...filters, [FILTER_KEYS.KEY_HASH]: "" };
	if (LOG_ERROR_STATUSES.includes(filters[FILTER_KEYS.STATUS])) return filters;
	return { ...filters, [FILTER_KEYS.ERROR_CODE]: "", [FILTER_KEYS.ERROR_MESSAGE]: "" };
}
