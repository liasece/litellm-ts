import { t, locale } from "@/features/platform/i18n/Locale";
/**
 * Speed 页面纯函数工具：区间推导、时间轴标签、图表行构建、模型过滤与中位线模式配色。
 *
 * 这些函数不依赖视图层或网络，页面与测试共用同一套「时间怎么对齐、数字怎么显示」。
 */

import { addDays, currentDayInTimeZone } from "../support/SpeedModels";
import type { SpeedMetric } from "../support/SpeedChartModels";
import type { SpeedBucket, SpeedModelSeries, SpeedPoint } from "../support/SpeedModels";

/**
 * 页面可选的统计区间（天）。
 *
 * 档位只决定起止自然日，聚合粒度由后端按区间长度推导：7 天及以内按小时，更长按天，
 * 因此 15 天与 30/90 天一样读日线。端点只限制最大跨度、不限定具体档位，新增一项
 * 无需改后端。
 */
export const SPEED_RANGE_OPTIONS: ReadonlyArray<{ readonly value: number; readonly label: string }> = [
	{
		value: 1,
		get label() {
			return t("Last 24 hours");
		},
	},
	{
		value: 7,
		get label() {
			return t("Last 7 days");
		},
	},
	{
		value: 15,
		get label() {
			return t("Last 15 days");
		},
	},
	{
		value: 30,
		get label() {
			return t("Last 30 days");
		},
	},
	{
		value: 90,
		get label() {
			return t("Last 90 days");
		},
	},
];

/** 曲线配色的默认上界：250 TPS 视为 100% 饱和（纯红），更高的取值不再更红 */
export const SPEED_FULL_SATURATION_TPS = 250;

/** 颜色上限的允许范围。上限太低会让几乎所有模型都变成纯红，太高则失去区分度。 */
export const SPEED_SATURATION_TPS_MIN = 1;
export const SPEED_SATURATION_TPS_MAX = 10_000;

/**
 * 把用户输入或浏览器里读到的颜色上限收敛成一个可用值。
 *
 * 空值、非数字和非正数回退到默认上限；有效数字四舍五入并夹在允许范围内。
 * 颜色计算和持久化都走这里，避免界面上出现「输入 0 后整张图全红」或写入 NaN。
 * @param value - 输入框、localStorage 或旧数据里的原始值
 */
export function normalizeSpeedSaturationTps(value: unknown): number {
	let numeric = Number.NaN;
	if (typeof value === "number") numeric = value;
	else if (typeof value === "string" && value.trim() !== "") numeric = Number(value);
	if (!Number.isFinite(numeric) || numeric <= 0) {
		return SPEED_FULL_SATURATION_TPS;
	}
	return Math.min(SPEED_SATURATION_TPS_MAX, Math.max(SPEED_SATURATION_TPS_MIN, Math.round(numeric)));
}

export interface SpeedRange {
	readonly startDate: string;
	readonly endDate: string;
}

export interface SpeedChartRow {
	readonly timestamp: number;
	readonly label: string;
	/**
	 * 该时段逐请求输出 TPS 的中位数，曲线的纵向取值；没有可用样本时为 null，图表据此断线。
	 *
	 * 曲线画中位数而不是 token 加权平均：平均被少数超长请求的生成窗口拉偏，读数不再代表
	 * 典型请求；中位数回答「一半请求比它快、一半比它慢」。平均值仍保留在 {@link avgTps}，
	 * 只在 tooltip 里作为对照显示。
	 */
	readonly tps: number | null;
	/** 同一时段的 token 加权平均 TPS（Σ输出 token ÷ Σ生成秒数），只用于 tooltip 对照 */
	readonly avgTps: number | null;
	/**
	 * 该时段首字延迟的中位数（秒），蓝色曲线的纵向取值；没有样本或响应缺该字段时为 null。
	 *
	 * 与 {@link tps} 来自同一批请求：后端用同一个 eligible 门槛筛出样本，两条曲线才能在同一
	 * 时段直接对照。它是独立的量，不是 tps 的分母。
	 */
	readonly ttft: number | null;
	/** 同一时段按请求数加权的平均首字延迟（秒），只用于 tooltip 对照 */
	readonly avgTtft: number | null;
	readonly requests: number;
	readonly tpsDistribution?: SpeedDistribution;
	readonly ttftDistribution?: SpeedDistribution;
}

interface SpeedDistribution {
	readonly deciles: readonly number[];
	readonly band?: readonly number[];
}

// P1 和 P99 必须来自原始请求。旧响应的十分位不能可靠地还原两端长尾。
export function speedDistribution(point: SpeedPoint, metric: SpeedMetric): SpeedDistribution | undefined {
	const deciles = metric === "tps" ? point.tps_quantiles : point.ttft_quantiles;
	if (!deciles || deciles.length !== 11) return undefined;
	const low = metric === "tps" ? point.p01_tps : point.p01_ttft;
	const high = metric === "tps" ? point.p99_tps : point.p99_ttft;
	if (low == null || high == null || !(deciles[0] <= low && low <= deciles[1] && deciles[9] <= high && high <= deciles[10]))
		return { deciles };
	return { deciles, band: [low, ...deciles.slice(1, 10), high] };
}

export function speedTooltipRows(row: SpeedChartRow, bands: boolean) {
	const { tpsDistribution: tps, ttftDistribution: ttft } = row;
	const median = { percentile: 50, tps: row.tps, ttft: row.ttft };
	if (!bands || (!tps && !ttft)) return [median];
	const decile = (index: number) => ({ percentile: index * 10, tps: tps?.deciles[index] ?? null, ttft: ttft?.deciles[index] ?? null });
	const boundary = (percentile: 1 | 99) => {
		const index = percentile === 1 ? 0 : 10;
		return { percentile, tps: tps?.band?.[index] ?? null, ttft: ttft?.band?.[index] ?? null };
	};
	const summary = [decile(10), boundary(99), decile(9), median, decile(1), boundary(1), decile(0)];
	return summary.filter((entry) => entry.tps !== null || entry.ttft !== null);
}

/** 纵向渐变上的一个停靠点 */
export interface SpeedStrokeStop {
	readonly offset: number;
	readonly color: string;
}

/**
 * 图表时间轴的右端时刻。
 *
 * 后端已经去掉了还没发生的时段，最后一个桶是当前所在的小时（或当天），它的起点早于
 * 现在：直接把轴右端放在桶起点会让人以为「数据只到整点」，放在下一个桶边界又画出了
 * 未来。区间包含今天时把右端取为此刻，曲线末端与右边缘之间那段就是「这一小时还没走完」。
 *
 * 历史区间没有「现在」的位置，返回 null 让调用方沿用最后一个桶的起点。
 * @param endDate - 响应里的结束自然日（YYYY-MM-DD）
 * @param timezone - 分桶时区
 * @param now - 当前时刻（便于测试）
 */
export function speedChartAxisEnd(endDate: string, timezone: string, now: Date = new Date()): number | null {
	if (!endDate || endDate !== currentDayInTimeZone(timezone, now)) {
		return null;
	}
	const timestamp = now.getTime();
	return Number.isFinite(timestamp) ? timestamp : null;
}

/**
 * 由「最近 N 天」推出接口需要的起止日期（按浏览器时区的自然日）。
 * @param days - 天数，至少 1
 * @param timezone - IANA 时区名
 * @param now - 当前时刻（便于测试）
 */
export function resolveSpeedRange(days: number, timezone: string, now: Date = new Date()): SpeedRange {
	const safeDays = Math.max(1, Math.floor(days));
	const endDate = currentDayInTimeZone(timezone, now);
	return { startDate: addDays(endDate, -(safeDays - 1)), endDate };
}

/**
 * 输出 TPS 的统一显示格式：保留一位小数，非有限值显示为 -。
 * @param value - TPS 数值
 */
export function formatTps(value: number | null): string {
	if (value === null || !Number.isFinite(value)) {
		return "-";
	}
	return value.toFixed(1);
}

// 全页的时间桶与横轴刻度共用同一种格式，只保留当前语言、粒度和时区的格式器。
let lastFormat: { language: string; bucket: SpeedBucket; timezone: string; formatter: Intl.DateTimeFormat } | undefined;

/**
 * 时间桶的本地时间标签。
 * @param timestamp - 桶起点的毫秒时间戳
 * @param bucket - 粒度
 * @param timezone - IANA 时区名
 */
export function formatSpeedBucketLabel(timestamp: number, bucket: SpeedBucket, timezone: string): string {
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) {
		return "";
	}
	const language = locale.value;
	if (!lastFormat || lastFormat.language !== language || lastFormat.bucket !== bucket || lastFormat.timezone !== timezone) {
		const formatter = new Intl.DateTimeFormat(language, {
			timeZone: timezone,
			month: "2-digit",
			day: "2-digit",
			...(bucket === "hour" ? ({ hour: "2-digit", minute: "2-digit", hour12: false } as const) : {}),
		});
		lastFormat = { language, bucket, timezone, formatter };
	}
	return lastFormat.formatter.format(date);
}

/**
 * 把接口返回的稀疏数据点铺到完整时间轴上。
 *
 * 时间轴来自后端（与分桶用同一套时区规则），没有样本的时段留 null：图表据此断线，
 * 而不是把前后两个点直接连起来假装中间有数据。样本不足的时段后端已经剔除，这里同样表现为空。
 * 曲线的取值是中位数（p50_tps / p50_ttft），平均值只带进行里给 tooltip 对照。
 * @param points - 接口数据点
 * @param buckets - 完整桶时间轴（UTC ISO-8601）
 * @param bucket - 粒度
 * @param timezone - IANA 时区名
 */
export function buildSpeedChartRows(
	points: readonly SpeedPoint[],
	buckets: readonly string[],
	bucket: SpeedBucket,
	timezone: string,
): SpeedChartRow[] {
	const byTimestamp = new Map<number, SpeedPoint>();
	for (const point of points) {
		const timestamp = Date.parse(point.bucket);
		if (Number.isFinite(timestamp) && Number.isFinite(point.p50_tps)) {
			byTimestamp.set(timestamp, point);
		}
	}

	const rows: SpeedChartRow[] = [];
	for (const iso of buckets) {
		const timestamp = Date.parse(iso);
		if (!Number.isFinite(timestamp)) {
			continue;
		}
		const point = byTimestamp.get(timestamp);
		rows.push({
			timestamp,
			label: formatSpeedBucketLabel(timestamp, bucket, timezone),
			tps: point ? point.p50_tps : null,
			avgTps: point && Number.isFinite(point.avg_tps) ? point.avg_tps : null,
			// 旧响应没有 avg_ttft / p50_ttft 字段：按缺失处理，TTFT 曲线在该处断开，而不是画成 0 秒。
			ttft: point && Number.isFinite(point.p50_ttft) ? (point.p50_ttft as number) : null,
			avgTtft: point && Number.isFinite(point.avg_ttft) ? (point.avg_ttft as number) : null,
			requests: point ? point.requests : 0,
			tpsDistribution: point && speedDistribution(point, "tps"),
			ttftDistribution: point?.p50_ttft == null ? undefined : speedDistribution(point, "ttft"),
		});
	}
	return rows;
}

/**
 * 首字延迟（TTFT）的统一显示格式：保留两位小数，非有限值显示为 -。
 *
 * 与 TPS 一样是秒级读数，但 TTFT 常在 0.x 秒到几十秒之间，一位小数会把 0.4 与 0.6
 * 显示成同值；Logs 页的 TTFT 列也保留两位。
 * @param value - 秒数
 */
export function formatTtft(value: number | null): string {
	if (value === null || !Number.isFinite(value)) {
		return "-";
	}
	return value.toFixed(2);
}

/**
 * 一组序列的稳定标识：模型名与供应商一起参与，避免同一模型的不同供应商在列表里
 * 被当成同一个条目（v-for key、单卡状态都以它为准）。
 * @param entry - 模型序列
 */
export function speedModelKey(entry: Pick<SpeedModelSeries, "model" | "provider">): string {
	return entry.provider + "\u0000" + entry.model;
}

/**
 * 按卡片右上角的主指标排序：逐请求 TPS 中位数降序。
 *
 * 后端按 token 加权平均排序，卡片改成显示中位数后必须用同一指标重排，
 * 否则首张卡片看起来会比后面的卡片慢。中位数相同时再比较平均值、样本量和
 * 模型/供应商名，保证刷新与筛选后的顺序稳定。
 * @param models - 当前可见的模型序列
 */
export function sortSpeedModels(models: readonly SpeedModelSeries[]): SpeedModelSeries[] {
	return Array.from(models).sort(
		(left, right) =>
			right.p50_tps - left.p50_tps ||
			right.avg_tps - left.avg_tps ||
			right.requests - left.requests ||
			left.model.localeCompare(right.model) ||
			left.provider.localeCompare(right.provider),
	);
}

/**
 * 按模型名或供应商过滤（大小写不敏感）。
 *
 * 供应商同样是可见身份的一部分：两张卡片模型名相同、供应商不同时，用户会直接搜索
 * 供应商来找到其中一张。
 * @param models - 模型序列
 * @param query - 搜索词
 */
export function filterSpeedModels(models: readonly SpeedModelSeries[], query: string): SpeedModelSeries[] {
	const needle = query.trim().toLowerCase();
	const list = Array.from(models);
	if (needle.length === 0) {
		return list;
	}
	return list.filter((entry) => entry.model.toLowerCase().includes(needle) || entry.provider.toLowerCase().includes(needle));
}

/**
 * 按输出 TPS 取曲线颜色。
 *
 * 绝对标尺：0 TPS 是青绿，达到配置的上限时是 100% 饱和的纯红，超过上限仍是纯红。
 * 用绝对值而不是「本图最高点」来决定颜色，跨卡片才能横向比较：同样是红色，
 * 在任何一张卡片里都代表同一个速度量级。
 * @param tps - 输出 TPS
 * @param saturationTps - 颜色饱和上限，默认 250 TPS；页面设置会传同一个值给所有卡片
 */
export function speedStrokeColor(tps: number, saturationTps: number = SPEED_FULL_SATURATION_TPS): string {
	const full = normalizeSpeedSaturationTps(saturationTps);
	const ratio = Number.isFinite(tps) && tps > 0 ? Math.min(1, tps / full) : 0;
	const hue = 175 * (1 - ratio);
	const saturation = 70 + 30 * ratio;
	return "hsl(" + hue.toFixed(1) + ", " + saturation.toFixed(1) + "%, 45%)";
}

/**
 * 生成纵向渐变的停靠点，让曲线颜色随取值变化。
 *
 * 返回值按「图上方 → 图下方」排列：offset 0 对应本图最大值，offset 1 对应最小值，
 * 与 recharts 折线在 objectBoundingBox 中的纵向位置一致。
 * @param domainMin - 本图纵轴最小值
 * @param domainMax - 本图纵轴最大值
 * @param saturationTps - 颜色饱和上限，默认 250 TPS
 */
export function buildSpeedStrokeStops(
	domainMin: number,
	domainMax: number,
	saturationTps: number = SPEED_FULL_SATURATION_TPS,
): SpeedStrokeStop[] {
	const full = normalizeSpeedSaturationTps(saturationTps);
	const span = domainMax - domainMin;
	if (!Number.isFinite(span) || span <= 0) {
		const flat = speedStrokeColor(domainMax, full);
		return [
			{ offset: 0, color: flat },
			{ offset: 1, color: flat },
		];
	}

	const values = new Set<number>();
	const steps = 8;
	for (let index = 0; index <= steps; index += 1) {
		values.add(domainMin + (span * index) / steps);
	}
	// 饱和拐点落在区间内时固定一个停靠点，避免拐点被采样跨过
	if (full > domainMin && full < domainMax) {
		values.add(full);
	}

	return Array.from(values)
		.sort((left, right) => right - left)
		.map((value) => ({
			offset: Math.min(1, Math.max(0, (domainMax - value) / span)),
			color: speedStrokeColor(value, full),
		}));
}
