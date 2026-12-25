import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import type { TimeRangePresetOption, TimeRangeSelection } from "../logic/TimeRangeLogic";
import { formatTimeRangeText, isAllTimeInterval, parseLocalDateTime } from "../logic/TimeRangeLogic";
import type { UiTableActiveFilter } from "../support/UiTableFilterModels";

export const ALL_TIME_PRESET = {
	get label() {
		return t("All Time");
	},
	value: 0,
	unit: "all",
} as const;

/** 管理列表常见的“日粒度”档位：注册、创建、更新、删除时间。 */
export const DATE_RANGE_PRESETS: readonly TimeRangePresetOption[] = [
	ALL_TIME_PRESET,
	{
		get label() {
			return t("Last 24 Hours");
		},
		value: 24,
		unit: "hours",
	},
	{
		get label() {
			return t("Last 7 Days");
		},
		value: 7,
		unit: "days",
	},
	{
		get label() {
			return t("Last 30 Days");
		},
		value: 30,
		unit: "days",
	},
	{
		get label() {
			return t("Last 90 Days");
		},
		value: 90,
		unit: "days",
	},
	{
		get label() {
			return t("Last Year");
		},
		value: 365,
		unit: "days",
	},
];

/** 非日志列表的默认档位；日志仍使用自己的 QUICK_SELECT_OPTIONS。 */
export const DEFAULT_TIME_RANGE_PRESETS: readonly TimeRangePresetOption[] = [
	ALL_TIME_PRESET,
	{
		get label() {
			return t("Last 15 Minutes");
		},
		value: 15,
		unit: "minutes",
	},
	{
		get label() {
			return t("Last Hour");
		},
		value: 1,
		unit: "hours",
	},
	{
		get label() {
			return t("Last 4 Hours");
		},
		value: 4,
		unit: "hours",
	},
	{
		get label() {
			return t("Last 24 Hours");
		},
		value: 24,
		unit: "hours",
	},
	{
		get label() {
			return t("Last 7 Days");
		},
		value: 7,
		unit: "days",
	},
];

/** 把后端可能返回的 ISO 字符串、毫秒/秒时间戳统一成毫秒；无法解析时返回 null。 */
export function timestampMs(value: unknown): number | null {
	if (value === null || value === undefined || value === "") return null;
	if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return null;
		// 10 位秒级时间戳落在 2001–2286 年；13 位毫秒级直接使用。
		return value > 0 && value < 100_000_000_000 ? value * 1_000 : value;
	}
	if (typeof value === "string") {
		const numeric = Number(value);
		if (value.trim() !== "" && Number.isFinite(numeric) && /^\d+(\.\d+)?$/.test(value.trim())) return timestampMs(numeric);
		const parsed = parseLocalDateTime(value)?.getTime() ?? new Date(value).getTime();
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

export interface LocalTimeRangeFilter<T> {
	readonly key: string;
	readonly label: string;
	readonly activeFilter: UiTableActiveFilter | null;
	readonly applied: boolean;
	/** 当前已应用值；从未应用时是两端 ∞ 的 All Time，供面板回显。 */
	readonly current: TimeRangeSelection;
	apply(value: TimeRangeSelection): void;
	clear(): boolean;
	filterRows(rows: readonly T[]): T[];
}

/**
 * 表格在客户端持有全量数据时使用的时间范围筛选。
 * 服务端分页表不要把本组合器当全量筛选；必须把条件送进查询。
 */
export function useTimeRangeFilter<T>(options: {
	key: string;
	label: string;
	getValue: (row: T) => unknown;
	presets?: readonly TimeRangePresetOption[];
}): LocalTimeRangeFilter<T> {
	const presets = options.presets ?? DEFAULT_TIME_RANGE_PRESETS;
	const selection = ref<TimeRangeSelection | null>(null);
	const current = computed<TimeRangeSelection>(
		() =>
			selection.value ?? {
				startTime: "",
				endTime: "",
				startUnbounded: true,
				endUnbounded: true,
				preset: { value: ALL_TIME_PRESET.value, unit: ALL_TIME_PRESET.unit },
			},
	);
	const activeFilter = computed<UiTableActiveFilter | null>(() => {
		const value = selection.value;
		if (!value || isAllTimeInterval(value.preset) || (value.startUnbounded && value.endUnbounded)) return null;
		const text = formatTimeRangeText(value, presets);
		return { key: options.key, label: options.label, value: text, text, match: "exact" };
	});
	function apply(value: TimeRangeSelection): void {
		selection.value = value;
	}
	function clear(): boolean {
		if (!selection.value) return false;
		selection.value = null;
		return true;
	}
	function filterRows(rows: readonly T[]): T[] {
		const value = selection.value;
		if (!value || (value.startUnbounded && value.endUnbounded)) return rows as T[];
		const start = value.startUnbounded ? null : (parseLocalDateTime(value.startTime)?.getTime() ?? null);
		const end = value.endUnbounded ? null : (parseLocalDateTime(value.endTime)?.getTime() ?? null);
		return rows.filter((row) => {
			const at = timestampMs(options.getValue(row));
			// 时间缺失的行无法证明落在窗口内；筛选时排除，和“全部时间”区分开。
			if (at === null) return false;
			if (start !== null && at < start) return false;
			if (end !== null && at > end) return false;
			return true;
		});
	}
	return {
		key: options.key,
		label: options.label,
		get activeFilter() {
			return activeFilter.value;
		},
		get current() {
			return current.value;
		},
		get applied() {
			return activeFilter.value !== null;
		},
		apply,
		clear,
		filterRows,
	};
}
