import {
	ALL_TIME_UNIT,
	TIME_RANGE_SCALE_OPTIONS,
	computeTimeWindow,
	customTimeDraft,
	defaultTimeDraft,
	formatDateTimeLabel,
	formatDuration,
	formatTimeRangeText as formatGenericTimeRangeText,
	intervalLabel,
	isAllTimeInterval,
	parseLocalDateTime,
	presetTimeDraft,
	ratioForTime,
	scaleSpanMs,
	snapStepMs,
	snapTime,
	timeAtRatio,
	timeTicks,
	validateTimeRange,
	type TimeRangeDraft,
	type TimeRangeInterval,
	type TimeRangePresetOption,
	type TimeRangeScale,
	type TimeRangeSelection,
	type TimeRangeTick,
	type TimeRangeWindow,
} from "../../platform/logic/TimeRangeLogic";
import { QUICK_SELECT_OPTIONS } from "../support/LogsConstants";

/**
 * Logs 对时间范围底座的业务绑定：预设文案、默认档位和 chip 文案。
 * 交互与计算在 platform/logic/TimeRangeLogic，其他列表复用底座时传入自己的预设表。
 */
export type LogsTimeScale = TimeRangeScale;
export type LogsTimeInterval = TimeRangeInterval;
export type LogsTimeDraft = TimeRangeDraft;
export type LogsTimeRangeSelection = TimeRangeSelection;
export type LogsTimeWindow = TimeRangeWindow;
export type LogsTimeTick = TimeRangeTick;

export const LOGS_TIME_SCALE_OPTIONS = TIME_RANGE_SCALE_OPTIONS;

export {
	ALL_TIME_UNIT,
	computeTimeWindow,
	customTimeDraft,
	defaultTimeDraft,
	formatDateTimeLabel,
	formatDuration,
	isAllTimeInterval,
	parseLocalDateTime,
	presetTimeDraft,
	ratioForTime,
	scaleSpanMs,
	snapStepMs,
	snapTime,
	timeAtRatio,
	timeTicks,
	validateTimeRange,
};

export function logsPresets(): readonly TimeRangePresetOption[] {
	return QUICK_SELECT_OPTIONS;
}

export function logsIntervalLabel(interval: LogsTimeInterval | null): string {
	return intervalLabel(interval, QUICK_SELECT_OPTIONS);
}

/** Logs 的 chip / 摘要固定使用自己的预设表，调用方不必重复传。 */
export function formatTimeRangeText(
	draft: Pick<LogsTimeDraft, "startTime" | "endTime" | "startUnbounded" | "endUnbounded" | "preset">,
): string {
	return formatGenericTimeRangeText(draft, QUICK_SELECT_OPTIONS);
}
