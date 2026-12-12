import { locale, t } from "@/features/platform/i18n/Locale";
import { isLocalDateTime, localDateTime, subtractInterval } from "./DateTimeLogic";

/** 一个预设档位；`unit: "all"` 表示不过滤。 */
export interface TimeRangePresetOption {
	label: string;
	value: number;
	unit: string;
}

export const ALL_TIME_UNIT = "all";

/** 时间线的观察尺度；只改变视野和刻度，不直接改变筛选范围。 */
export type TimeRangeScale = "day" | "week" | "month" | "year";

export const TIME_RANGE_SCALE_OPTIONS: readonly { key: TimeRangeScale; label: string }[] = [
	{
		key: "day",
		get label() {
			return t("Day");
		},
	},
	{
		key: "week",
		get label() {
			return t("Week");
		},
	},
	{
		key: "month",
		get label() {
			return t("Month");
		},
	},
	{
		key: "year",
		get label() {
			return t("Year");
		},
	},
];

export interface TimeRangeInterval {
	value: number;
	unit: string;
}

/** 浮窗里的草稿；preset 为 null 表示用户已经手动改过范围。 */
export interface TimeRangeDraft {
	startTime: string;
	endTime: string;
	startUnbounded: boolean;
	endUnbounded: boolean;
	preset: TimeRangeInterval | null;
}

/** 浮窗 Apply 时提交给列表的唯一结果。 */
export interface TimeRangeSelection {
	startTime: string;
	endTime: string;
	startUnbounded: boolean;
	endUnbounded: boolean;
	preset: TimeRangeInterval | null;
}

export interface TimeRangeWindow {
	start: number;
	end: number;
}

export interface TimeRangeTick {
	at: number;
	label: string;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const SCALE_SPAN_MS: Record<TimeRangeScale, number> = {
	day: DAY_MS,
	week: 7 * DAY_MS,
	month: 30 * DAY_MS,
	year: 365 * DAY_MS,
};

const SCALE_SNAP_MS: Record<TimeRangeScale, number> = {
	day: 5 * MINUTE_MS,
	week: 15 * MINUTE_MS,
	month: HOUR_MS,
	year: DAY_MS,
};

export function scaleSpanMs(scale: TimeRangeScale): number {
	return SCALE_SPAN_MS[scale];
}

export function snapStepMs(scale: TimeRangeScale): number {
	return SCALE_SNAP_MS[scale];
}

export function parseLocalDateTime(value: string): Date | null {
	if (!isLocalDateTime(value)) return null;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date : null;
}

export function isAllTimeInterval(interval: TimeRangeInterval | null): boolean {
	return interval?.unit === ALL_TIME_UNIT;
}

/** 预设名从调用方传入的档位表读取，平台层不绑定某个业务的“最近 7 天”列表。 */
export function intervalLabel(interval: TimeRangeInterval | null, presets: readonly TimeRangePresetOption[] = []): string {
	if (!interval) return t("Custom");
	return presets.find((option) => option.value === interval.value && option.unit === interval.unit)?.label ?? t("Custom");
}

/**
 * 预设只生成草稿；终点保持“不限”，让服务端用请求时的 now 收口，
 * 避免客户端整秒精度把刚写入的在途行挡在窗口外。
 */
export function presetTimeDraft(interval: TimeRangeInterval, now: Date = new Date()): TimeRangeDraft {
	if (isAllTimeInterval(interval)) {
		return {
			startTime: subtractInterval(24, "hours", now),
			endTime: localDateTime(now),
			startUnbounded: true,
			endUnbounded: true,
			preset: { value: interval.value, unit: interval.unit },
		};
	}
	return {
		startTime: subtractInterval(interval.value, interval.unit, now),
		endTime: localDateTime(now),
		startUnbounded: false,
		endUnbounded: true,
		preset: { value: interval.value, unit: interval.unit },
	};
}

export function customTimeDraft(startTime: string, endTime: string, startUnbounded = false, endUnbounded = false): TimeRangeDraft {
	return { startTime, endTime, startUnbounded, endUnbounded, preset: null };
}

export function validateTimeRange(draft: Pick<TimeRangeDraft, "startTime" | "endTime" | "startUnbounded" | "endUnbounded">): string | null {
	const start = draft.startUnbounded ? null : parseLocalDateTime(draft.startTime);
	const end = draft.endUnbounded ? null : parseLocalDateTime(draft.endTime);
	if (!draft.startUnbounded && !start) return t("Start time is invalid");
	if (!draft.endUnbounded && !end) return t("End time is invalid");
	if (start && end && start.getTime() >= end.getTime()) return t("Start must be before end");
	return null;
}

export function formatDateTimeLabel(value: string): string {
	const date = parseLocalDateTime(value);
	if (!date) return value;
	return date.toLocaleString(locale.value, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/**
 * 表格上方 chip 和浮窗摘要共用一套文案。
 * 只有一端不限时明确写 From / Until，避免把开区间伪装成有限的 24 小时。
 */
export function formatTimeRangeText(
	draft: Pick<TimeRangeDraft, "startTime" | "endTime" | "startUnbounded" | "endUnbounded" | "preset">,
	presets: readonly TimeRangePresetOption[] = [],
): string {
	if (draft.preset) return intervalLabel(draft.preset, presets);
	if (draft.startUnbounded && draft.endUnbounded) return t("All Time");
	if (draft.startUnbounded) return t("Until") + " " + formatDateTimeLabel(draft.endTime);
	if (draft.endUnbounded) return t("From") + " " + formatDateTimeLabel(draft.startTime);
	return formatDateTimeLabel(draft.startTime) + " → " + formatDateTimeLabel(draft.endTime);
}

export function formatDuration(startTime: string, endTime: string, startUnbounded: boolean, endUnbounded: boolean): string {
	if (startUnbounded && endUnbounded) return t("All time");
	if (startUnbounded || endUnbounded) return formatTimeRangeText(customTimeDraft(startTime, endTime, startUnbounded, endUnbounded));
	const start = parseLocalDateTime(startTime),
		end = parseLocalDateTime(endTime);
	if (!start || !end || end.getTime() <= start.getTime()) return "—";
	const totalMinutes = Math.round((end.getTime() - start.getTime()) / MINUTE_MS);
	const days = Math.floor(totalMinutes / (24 * 60));
	const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return days + "d " + hours + "h";
	if (hours > 0) return hours + "h " + minutes + "m";
	return minutes + "m";
}

/**
 * 把草稿放进一个可观察的窗口。
 * 两端都不限时没有真实范围，用一个近期的尺度窗口作为“可拉选”的起点；
 * 有一端不限时以有限端为锚，避免时间线空白。
 */
export function computeTimeWindow(draft: TimeRangeDraft, scale: TimeRangeScale, now: Date = new Date()): TimeRangeWindow {
	const span = SCALE_SPAN_MS[scale];
	const nowMs = now.getTime();
	let start = parseLocalDateTime(draft.startTime)?.getTime();
	let end = parseLocalDateTime(draft.endTime)?.getTime();
	if (draft.startUnbounded && draft.endUnbounded) {
		end = nowMs;
		start = nowMs - Math.max(span, 2 * DAY_MS);
	} else if (draft.startUnbounded) {
		end ??= nowMs;
		start = end - span;
	} else if (draft.endUnbounded) {
		// 预设的终点是“现在”，不能拿 start + 一个尺度跨度当作终点，否则视野会整体偏移。
		start ??= nowMs - span;
		end ??= nowMs;
		if (end <= start) end = start + span;
	} else {
		start ??= nowMs - span;
		end ??= nowMs;
	}
	if (start >= end) {
		const center = start;
		start = center - span / 2;
		end = center + span / 2;
	}
	const duration = end - start;
	const viewSpan = Math.max(span, duration * 1.25, MINUTE_MS);
	const center = (start + end) / 2;
	return { start: center - viewSpan / 2, end: center + viewSpan / 2 };
}

export function ratioForTime(at: number, window: TimeRangeWindow): number {
	if (window.end <= window.start) return 0;
	return Math.min(1, Math.max(0, (at - window.start) / (window.end - window.start)));
}

export function timeAtRatio(ratio: number, window: TimeRangeWindow): number {
	return window.start + Math.min(1, Math.max(0, ratio)) * (window.end - window.start);
}

/** 按当前尺度吸附到易读的分钟/小时/天，拖动时不会停在 10:03:47 这类时间。 */
export function snapTime(at: number, scale: TimeRangeScale): number {
	const step = SCALE_SNAP_MS[scale];
	return Math.round(at / step) * step;
}

function tickLabel(at: number, scale: TimeRangeScale): string {
	const date = new Date(at);
	if (scale === "day") return date.toLocaleTimeString(locale.value, { hour: "numeric", minute: "2-digit", hour12: false });
	if (scale === "year") return date.toLocaleDateString(locale.value, { month: "short", year: "numeric" });
	return date.toLocaleDateString(locale.value, { month: "short", day: "numeric" });
}

/** 四个端点/三分点标签；移动端由 CSS 隐藏中间项，不靠减少事实来适配。 */
export function timeTicks(window: TimeRangeWindow, scale: TimeRangeScale): TimeRangeTick[] {
	return [0, 1 / 3, 2 / 3, 1].map((ratio) => {
		const at = timeAtRatio(ratio, window);
		return { at, label: tickLabel(at, scale) };
	});
}

export function defaultTimeDraft(now: Date = new Date()): TimeRangeDraft {
	return presetTimeDraft({ value: 0, unit: ALL_TIME_UNIT }, now);
}
