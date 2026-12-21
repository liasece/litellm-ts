import { t } from "@/features/platform/i18n/Locale";
/** 配额的展示状态；颜色与耗尽文案都由同一套归一化结果决定。 */
export type QuotaTone = "danger" | "warning" | "ok";

/** 进度条和标签统一使用取整后的剩余百分比，避免显示 0% 但状态仍是“未耗尽”。 */
export function roundedRemainingPercent(value: number | null): number | null {
	if (value === null || !Number.isFinite(value)) return null;
	return Math.max(0, Math.min(100, Math.round(value)));
}

/** 显示为 0% 时按耗尽处理；0.21% 这类浮点余量也会触发红色。 */
export function isRemainingExhausted(value: number | null): boolean {
	return roundedRemainingPercent(value) === 0;
}

/**
 * 剩余额度的颜色档位。
 *
 * 阈值仍按真实百分比计算，只有“耗尽”使用展示取整值，保证 0.21% 与 0%
 * 在界面上的红色状态一致。
 */
export function remainingTone(value: number | null): QuotaTone {
	if (value === null || !Number.isFinite(value)) return "ok";
	if (isRemainingExhausted(value) || value < 20) return "danger";
	if (value < 50) return "warning";
	return "ok";
}

/** 与 UsageQuotaWindows、CliProxyQuotaCard 共用的颜色值。 */
export const QUOTA_TONE_COLORS: Readonly<Record<QuotaTone, string>> = {
	danger: "#ff4d4f",
	warning: "#faad14",
	ok: "#52c41a",
};

/** 倒计时文字用比进度条更深的同色系颜色，11px 小字在浅底上仍然可读。 */
export const QUOTA_TONE_TEXT_COLORS: Readonly<Record<QuotaTone, string>> = {
	danger: "#cf1322",
	warning: "#ad6800",
	ok: "#237804",
};

/** 消耗严重超前时渐变到的最深红色，仍保持 11px 小字在白底上的可读性。 */
const QUOTA_COUNTDOWN_DEEP_RED = "#8b0d18";
/** 消耗差在 5pp 内由绿渐变到黄，避免小幅波动也直接变黄。 */
const QUOTA_PACE_GREEN_PP = 5;
/** 消耗差达到该百分点后保持黄色，直到进入红色渐变。 */
const QUOTA_PACE_WARN_PP = 15;
/** 消耗差达到该百分点时渐变到最深红。 */
const QUOTA_PACE_DEEP_RED_PP = 30;

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function parseHexColor(value: string): [number, number, number] {
	const hex = value.replace("#", "");
	if (!/^[0-9a-f]{6}$/i.test(hex)) throw new Error(`Unsupported color: ${value}`);
	return [Number.parseInt(hex.slice(0, 2), 16), Number.parseInt(hex.slice(2, 4), 16), Number.parseInt(hex.slice(4, 6), 16)];
}

/** 在 RGB 空间做线性插值；倒计时颜色只在相邻档位之间过渡，不需要感知均匀的色彩空间。 */
function mixHexColor(from: string, to: string, ratio: number): string {
	const [fromR, fromG, fromB] = parseHexColor(from);
	const [toR, toG, toB] = parseHexColor(to);
	const mix = (a: number, b: number) => Math.round(a + (b - a) * clamp(ratio, 0, 1));
	return "#" + [mix(fromR, toR), mix(fromG, toG), mix(fromB, toB)].map((v) => v.toString(16).padStart(2, "0")).join("");
}

const MINUTE_MS = 60_000;
const HOUR_SECONDS = 3_600;
const DAY_SECONDS = 86_400;

/**
 * 从配额窗口名称推断完整限额周期的秒数。
 *
 * 上游只返回重置时刻，不返回周期起点；窗口名称里通常已有 5 小时 / 7 天 / 周 / 月，
 * 用完整周期才能把“还剩多久重置”换算成相对比例。模型级限额等名称里没有周期的窗口
 * 返回 null，调用方保持中性颜色，不凭猜测上色。
 * @param label - 配额窗口展示名，例如 “5 小时”“MiniMax · 7-day”“周”“月度”
 * @returns 周期秒数；无法识别时为 null
 */
export function quotaWindowPeriodSeconds(label: string): number | null {
	const text = label.trim().toLowerCase();
	if (text.length === 0) return null;
	const match = text.match(/(\d+(?:\.\d+)?)\s*[-–—]?\s*(小时|时|h|hours?|天|日|d|days?|周|星期|weeks?|w|月|months?)/);
	if (match) {
		const amount = Number(match[1]);
		if (!Number.isFinite(amount) || amount <= 0) return null;
		const unit = match[2] ?? "";
		if (/^(小时|时|h|hours?)$/.test(unit)) return amount * HOUR_SECONDS;
		if (/^(天|日|d|days?)$/.test(unit)) return amount * DAY_SECONDS;
		if (/^(周|星期|weeks?|w)$/.test(unit)) return amount * 7 * DAY_SECONDS;
		if (/^(月|months?)$/.test(unit)) return amount * 30 * DAY_SECONDS;
	}
	if (/\bweek(?:ly)?\b/.test(text) || /周/.test(label)) return 7 * DAY_SECONDS;
	if (/\bmonth(?:ly)?\b/.test(text) || /月/.test(label)) return 30 * DAY_SECONDS;
	return null;
}

/**
 * 纯时间兜底的颜色档位，只用于已耗尽窗口：越接近重置越绿。
 *
 * 剩余时间超过周期的 60% 显示红色，10%～60% 显示黄色，不超过 10% 才显示绿色；
 * 未耗尽窗口由 quotaCountdownColor 按消耗差上色，不经过这个函数。
 * 周期未知、重置时间缺失或非法时返回 null，由调用方保留文本原色。
 * @param resetsAt - 重置时刻
 * @param periodSeconds - 完整周期秒数；null 表示无法从窗口名推断
 * @param now - 当前时刻（便于测试）
 * @returns 颜色档位；无法判断时为 null
 */
export function quotaCountdownTone(resetsAt: string | null | undefined, periodSeconds: number | null, now = Date.now()): QuotaTone | null {
	const ratio = remainingPeriodRatio(resetsAt, periodSeconds, now);
	return ratio === null ? null : countdownToneForRatio(ratio);
}

/** 重置倒计时占完整周期的比例；已过期归零，便于复用同一套边界。 */
function remainingPeriodRatio(resetsAt: string | null | undefined, periodSeconds: number | null, now: number): number | null {
	if (periodSeconds === null || !Number.isFinite(periodSeconds) || periodSeconds <= 0 || !resetsAt) return null;
	const resetAt = Date.parse(resetsAt);
	if (!Number.isFinite(resetAt)) return null;
	const remainingSeconds = (resetAt - now) / 1_000;
	return remainingSeconds <= 0 ? 0 : Math.min(1, remainingSeconds / periodSeconds);
}

function countdownToneForRatio(ratio: number): QuotaTone {
	if (ratio > 0.6) return "danger";
	if (ratio > 0.1) return "warning";
	return "ok";
}

/**
 * 倒计时文字的最终颜色：未耗尽时按「消耗是否跑在时间前面」上色，
 * 已耗尽时按距离重置的时间上色。
 *
 * 纯时间底色会把「刚重置、消耗很低」也画成红色；这里改用消耗差
 * `已消耗% − 已过周期%`：没有超前为绿，0～5pp 由绿渐变到黄，
 * 5～15pp 保持黄，15～30pp 再由黄渐变到深红，超过 30pp 为深红。已耗尽时消耗差恒为时间比例，
 * 不再有判断价值，改按剩余周期取红/黄/绿，让颜色继续回答「还要等多久」。
 *
 * 剩余额度未知时返回 null，由调用方保留文本原色；周期未知时同样无法计算
 * 时间与消耗差，保持中性。
 */
export function quotaCountdownColor(
	resetsAt: string | null | undefined,
	periodSeconds: number | null,
	remainingPercent: number | null,
	now = Date.now(),
): string | null {
	const ratio = remainingPeriodRatio(resetsAt, periodSeconds, now);
	if (ratio === null || remainingPercent === null || !Number.isFinite(remainingPercent)) return null;
	if (isRemainingExhausted(remainingPercent)) return QUOTA_TONE_TEXT_COLORS[countdownToneForRatio(ratio)];
	const usedPercent = clamp(100 - remainingPercent, 0, 100);
	const elapsedPercent = (1 - ratio) * 100;
	const gap = usedPercent - elapsedPercent;
	if (gap <= 0) return QUOTA_TONE_TEXT_COLORS.ok;
	if (gap <= QUOTA_PACE_GREEN_PP)
		return mixHexColor(QUOTA_TONE_TEXT_COLORS.ok, QUOTA_TONE_TEXT_COLORS.warning, gap / QUOTA_PACE_GREEN_PP);
	if (gap <= QUOTA_PACE_WARN_PP) return QUOTA_TONE_TEXT_COLORS.warning;
	const pressure = clamp((gap - QUOTA_PACE_WARN_PP) / (QUOTA_PACE_DEEP_RED_PP - QUOTA_PACE_WARN_PP), 0, 1);
	// 黄→标准红→深红；中间经过标准红，避免黄与深红直接混合出浑浊的棕色。
	return pressure <= 0.5
		? mixHexColor(QUOTA_TONE_TEXT_COLORS.warning, QUOTA_TONE_TEXT_COLORS.danger, pressure * 2)
		: mixHexColor(QUOTA_TONE_TEXT_COLORS.danger, QUOTA_COUNTDOWN_DEEP_RED, (pressure - 0.5) * 2);
}

/**
 * 把配额窗口的重置时刻转成分钟级倒计时。
 *
 * 精确到秒没有意义：窗口通常以小时/天计，页面也只需要在跨分钟时更新。
 * 倒数不足一分钟时向上取整为“不到一分钟”，避免刚过期前显示 0 分钟；
 * 超过一天只保留天和小时，避免 43 分钟这种零碎单位稀释主要信息。
 */
export function formatResetCountdown(resetsAt: string | null | undefined, now = Date.now()): string | null {
	if (!resetsAt) return null;
	const resetAt = Date.parse(resetsAt);
	if (!Number.isFinite(resetAt)) return null;
	const remaining = resetAt - now;
	if (remaining <= 0) return t("now");
	if (remaining < MINUTE_MS) return t("in less than a minute");
	const minutes = Math.ceil(remaining / MINUTE_MS);
	if (minutes < 60) return t("in {duration}", { duration: durationPart(minutes, "minute") });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		const rest = minutes % 60;
		return t("in {duration}", {
			duration: [durationPart(hours, "hour"), rest ? durationPart(rest, "minute") : null].filter(Boolean).join(" "),
		});
	}
	const days = Math.floor(hours / 24);
	const restHours = hours % 24;
	return t("in {duration}", {
		duration: [durationPart(days, "day"), restHours ? durationPart(restHours, "hour") : null].filter(Boolean).join(" "),
	});
}

function durationPart(count: number, unit: "minute" | "hour" | "day"): string {
	// 单复数与语序都交给词典；逐段拼接后由 in {duration} 决定“in …”或“…后”。
	if (unit === "day") return t(count === 1 ? "{count} day" : "{count} days", { count });
	if (unit === "hour") return t(count === 1 ? "{count} hour" : "{count} hours", { count });
	return t(count === 1 ? "{count} minute" : "{count} minutes", { count });
}

/**
 * 同一倒计时的紧凑写法（in 5d 23h / in 10h 36m / in 42m / in <1m）。
 *
 * 表格里倒计时和进度条、窗口名共处一行，全称会把条挤到很短；单位缩写只用于这种
 * 空间受限的位置，完整说法与精确时间仍由 `formatResetCountdown` 和悬停提示提供。
 */
export function formatShortResetCountdown(resetsAt: string | null | undefined, now = Date.now()): string | null {
	if (!resetsAt) return null;
	const resetAt = Date.parse(resetsAt);
	if (!Number.isFinite(resetAt)) return null;
	const remaining = resetAt - now;
	if (remaining <= 0) return t("now");
	if (remaining < MINUTE_MS) return t("in <1m");
	const minutes = Math.ceil(remaining / MINUTE_MS);
	if (minutes < 60) return t("in {duration}", { duration: shortDurationPart(minutes, "m") });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		const rest = minutes % 60;
		return t("in {duration}", {
			duration: [shortDurationPart(hours, "h"), rest ? shortDurationPart(rest, "m") : null].filter(Boolean).join(" "),
		});
	}
	const days = Math.floor(hours / 24);
	const restHours = hours % 24;
	return t("in {duration}", {
		duration: [shortDurationPart(days, "d"), restHours ? shortDurationPart(restHours, "h") : null].filter(Boolean).join(" "),
	});
}

function shortDurationPart(count: number, unit: "d" | "h" | "m"): string {
	if (unit === "d") return t("{count}d", { count });
	if (unit === "h") return t("{count}h", { count });
	return t("{count}m", { count });
}
