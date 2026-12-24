import { isLocalDateTime, subtractInterval } from "./LogsDateLogic";
import type { LogsSortField } from "../support/LogsModels";
import {
	ALL_TIME_INTERVAL,
	DEFAULT_LOGS_PAGE_SIZE,
	isAllTimeInterval,
	LOGS_PAGE_SIZE_OPTIONS,
	QUICK_SELECT_OPTIONS,
} from "../support/LogsConstants";
import { createEmptyLogFilters, FILTER_KEYS, normalizeLogFilters, type LogFilterState, type ScalarFilterKey } from "./LogsFilterLogic";

const FILTER_URL_PARAMS: Record<ScalarFilterKey, string> = {
	[FILTER_KEYS.TEAM_ID]: "team_id",
	[FILTER_KEYS.KEY_HASH]: "api_key",
	[FILTER_KEYS.REQUEST_ID]: "request_id",
	[FILTER_KEYS.SESSION_ID]: "session_id",
	[FILTER_KEYS.USER_ID]: "user_id",
	[FILTER_KEYS.END_USER]: "end_user",
	[FILTER_KEYS.STATUS]: "status_filter",
	[FILTER_KEYS.KEY_ALIAS]: "key_alias",
	[FILTER_KEYS.ERROR_CODE]: "error_code",
	[FILTER_KEYS.ERROR_MESSAGE]: "error_message",
};
/** Model 是多选字段，用重复的 model_id 参数表达，不能放进单值映射表。 */
const MODEL_URL_PARAM = "model_id";

const VALID_SORT_FIELDS: LogsSortField[] = ["startTime", "spend", "total_tokens", "request_duration_ms"];

export interface LogsUrlState {
	filters: LogFilterState;
	/** 当前打开的日志详情；仅用于深链接，不参与列表筛选。 */
	selectedRequestId: string;
	currentPage: number;
	pageSize: number;
	startTime: string;
	endTime: string;
	/** true 表示查询里不发送该端日期，而不是把某个更早/更晚的时间当成边界。 */
	startUnbounded: boolean;
	endUnbounded: boolean;
	isCustomDate: boolean;
	selectedTimeInterval: {
		value: number;
		unit: string;
	};
	sortBy: LogsSortField;
	sortOrder: "asc" | "desc";
}

export interface LogsUrlDefaults {
	startTime: string;
	endTime: string;
}

function readPositiveInteger(value: string | null, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isValidDateTime(value: string | null): value is string {
	return isLocalDateTime(value);
}

export function readLogsUrlState(search: string, defaults: LogsUrlDefaults): LogsUrlState {
	const params = new URLSearchParams(search);
	const filters = createEmptyLogFilters();

	for (const filterName of Object.keys(FILTER_URL_PARAMS) as Array<ScalarFilterKey>) {
		filters[filterName] = params.get(FILTER_URL_PARAMS[filterName]) ?? "";
	}
	// Model 多选：重复的 model_id 参数逐个收集；空值跳过，避免把空串当成一个部署 ID。
	filters[FILTER_KEYS.MODEL] = [
		...new Set(
			params
				.getAll(MODEL_URL_PARAM)
				.map((value) => value.trim())
				.filter(Boolean),
		),
	];

	// 旧版工具栏的 Request ID 搜索迁移为表头筛选，保证历史链接仍指向同一条请求。
	const legacySearch = (params.get("logs_search") ?? "").trim();
	if (!filters[FILTER_KEYS.REQUEST_ID] && legacySearch) filters[FILTER_KEYS.REQUEST_ID] = legacySearch;

	const requestedPageSize = readPositiveInteger(params.get("logs_page_size"), DEFAULT_LOGS_PAGE_SIZE);
	const pageSize = LOGS_PAGE_SIZE_OPTIONS.includes(requestedPageSize as (typeof LOGS_PAGE_SIZE_OPTIONS)[number])
		? requestedPageSize
		: DEFAULT_LOGS_PAGE_SIZE;

	const requestedSortBy = params.get("logs_sort_by");
	const sortBy = VALID_SORT_FIELDS.includes(requestedSortBy as LogsSortField) ? (requestedSortBy as LogsSortField) : "startTime";
	const sortOrder = params.get("logs_sort_order") === "asc" ? "asc" : "desc";

	// 时间范围的默认档位是 All Time：不带 logs_time_* 参数即不过滤时间。
	const requestedIntervalUnit = params.get("logs_time_unit") ?? ALL_TIME_INTERVAL.unit;
	const requestedIntervalValue =
		requestedIntervalUnit === ALL_TIME_INTERVAL.unit ? ALL_TIME_INTERVAL.value : readPositiveInteger(params.get("logs_time_value"), 24);
	const selectedTimeInterval = QUICK_SELECT_OPTIONS.find(
		(option) => option.value === requestedIntervalValue && option.unit === requestedIntervalUnit,
	) ?? { value: ALL_TIME_INTERVAL.value, unit: ALL_TIME_INTERVAL.unit };

	const requestedStartTime = params.get("logs_start");
	const requestedEndTime = params.get("logs_end");
	const hasStart = isValidDateTime(requestedStartTime);
	const hasEnd = isValidDateTime(requestedEndTime);
	const startFlag = params.get("logs_start_unbounded") === "1";
	const endFlag = params.get("logs_end_unbounded") === "1";
	// 新链接用显式 flag 表示开区间；旧链接仍按“两个日期都存在”恢复 Custom。
	let isCustomDate = params.get("logs_custom_date") === "1" && (hasStart || hasEnd || startFlag || endFlag);
	let startUnbounded = false;
	let endUnbounded = false;
	if (isCustomDate) {
		startUnbounded = startFlag || !hasStart;
		endUnbounded = endFlag || !hasEnd;
		// 两端都不限就是 All Time；不再保留一个没有边界的 custom 状态。
		if (startUnbounded && endUnbounded) isCustomDate = false;
	}
	// All Time 不参与区间换算：startTime 仅作为自定义输入的默认值与详情回查提示保留。
	const isDefaultInterval = isAllTimeInterval(selectedTimeInterval);
	if (!isCustomDate && isDefaultInterval) {
		startUnbounded = true;
		endUnbounded = true;
	} else if (!isCustomDate) {
		// 预设只固定起点，终点交给服务端 now；这是开区间在列表协议里的既有语义。
		startUnbounded = false;
		endUnbounded = true;
	}

	return {
		filters: normalizeLogFilters(filters),
		selectedRequestId: params.get("log") ?? "",
		currentPage: readPositiveInteger(params.get("logs_page"), 1),
		pageSize,
		startTime: isCustomDate
			? !startUnbounded && hasStart
				? requestedStartTime
				: defaults.startTime
			: isDefaultInterval
				? defaults.startTime
				: subtractInterval(selectedTimeInterval.value, selectedTimeInterval.unit),
		endTime: isCustomDate && !endUnbounded && hasEnd ? requestedEndTime : defaults.endTime,
		startUnbounded,
		endUnbounded,
		isCustomDate,
		selectedTimeInterval: {
			value: selectedTimeInterval.value,
			unit: selectedTimeInterval.unit,
		},
		sortBy,
		sortOrder,
	};
}

function setOptionalParam(params: URLSearchParams, name: string, value: string, include: boolean) {
	if (include) {
		params.set(name, value);
	} else {
		params.delete(name);
	}
}

export function writeLogsUrlState(params: URLSearchParams, state: LogsUrlState): URLSearchParams {
	// Logs owns only its route marker and the parameters serialized below.
	// Rebuild from an allowlist so stale state from another page (for example
	// `tab=aliases`) cannot survive a Logs render and later leak through nav.
	const next = new URLSearchParams();
	if (params.get("page") === "logs") {
		next.set("page", "logs");
	}

	for (const filterName of Object.keys(FILTER_URL_PARAMS) as Array<ScalarFilterKey>) {
		const value = state.filters[filterName] ?? "";
		setOptionalParam(next, FILTER_URL_PARAMS[filterName], value, value !== "");
	}
	// Model 多选写回重复参数；逐个 append 保留顺序，空值不写入。
	for (const model of state.filters[FILTER_KEYS.MODEL]) {
		if (model) next.append(MODEL_URL_PARAM, model);
	}

	// The selected log is UI state, not a list filter; keep it across refreshes.
	setOptionalParam(next, "log", state.selectedRequestId, state.selectedRequestId !== "");

	setOptionalParam(next, "logs_page", String(state.currentPage), state.currentPage !== 1);
	setOptionalParam(next, "logs_page_size", String(state.pageSize), state.pageSize !== DEFAULT_LOGS_PAGE_SIZE);
	setOptionalParam(next, "logs_sort_by", state.sortBy, state.sortBy !== "startTime");
	setOptionalParam(next, "logs_sort_order", state.sortOrder, state.sortOrder !== "desc");
	setOptionalParam(next, "logs_custom_date", "1", state.isCustomDate);
	// 只序列化有限端；开区间由 flag 表达，避免把兜底输入值误写成真实边界。
	setOptionalParam(next, "logs_start", state.startTime, state.isCustomDate && !state.startUnbounded);
	setOptionalParam(next, "logs_end", state.endTime, state.isCustomDate && !state.endUnbounded);
	setOptionalParam(next, "logs_start_unbounded", "1", state.isCustomDate && state.startUnbounded);
	setOptionalParam(next, "logs_end_unbounded", "1", state.isCustomDate && state.endUnbounded);

	const isDefaultInterval = isAllTimeInterval(state.selectedTimeInterval);
	setOptionalParam(next, "logs_time_value", String(state.selectedTimeInterval.value), !state.isCustomDate && !isDefaultInterval);
	setOptionalParam(next, "logs_time_unit", state.selectedTimeInterval.unit, !state.isCustomDate && !isDefaultInterval);

	return next;
}
