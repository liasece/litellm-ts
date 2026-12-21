import type { BreakdownMetrics, DailyData, SpendMetrics, UsageDetailItem, UsageDetailResponse, UsageTeam } from "../support/UsageModels";
import { cacheHitRate, type ChartRow } from "./UsageChartLogic";
import { activitySeriesColors } from "./UsageSeriesPaletteLogic";
import { formatKeyLabel } from "./UsageSummaryLogic";

/**
 * Activity 顶部堆叠柱状图的数据。
 *
 * Token 图与花费图回答的是两个不同问题，所以各自按本榜排序：花费图不被“Token 很多但
 * 便宜”的实体挤乱，Token 图也不按价格排序。两张图都列出该指标的全部实体，不按名次
 * 合并任何余量：免费但 Token 巨大的实体与零 Token 但高花费的实体都会各自成段。
 *
 * 命中率按合计缓存读取 ÷ 合计 Token 加权，不能相加每日百分比。逐实体数值还保留在
 * `entities` 供可排序明细表使用；调用方必须先把 detail 分页取齐（见
 * `UsageOverviewStore.loadCompleteDetail`），避免只截第一页后柱高对不上当日总量：旧实现
 * 曾因 detail 按花费分页吃掉免费大用量模型而回归。
 */
export interface ActivitySeriesSlice {
	/** 图表系列名，同时也是柱状图数据对象的键。 */
	label: string;
	color: string;
	tokens: number;
	spend: number;
}

/** 一张图的数据：本图只包含该指标有数值的实体，图例顺序即本图排序。 */
export interface ActivitySeriesChart {
	rows: ChartRow[];
	categories: string[];
	colors: string[];
	/** 本图图例：按本图榜单顺序排列的实体。 */
	slices: ActivitySeriesSlice[];
}

/** 命中率图的图例项：图例文案之外还带上区间加权命中率，省一次悬浮查看。 */
export interface ActivityRateSlice {
	label: string;
	color: string;
	/** 区间内缓存读取的 token 与全部 token，命中率由两者相除得到。 */
	cacheRead: number;
	/** 区间内全部 token（输入 + 输出），即命中率的分母。 */
	tokens: number;
	rate: number;
}

/** 命中率图：每行一天的百分比，每个实体一条折线。 */
export interface ActivityRateChart {
	rows: ChartRow[];
	categories: string[];
	colors: string[];
	slices: ActivityRateSlice[];
}

export interface ActivitySeriesEntity {
	label: string;
	tokens: number;
	spend: number;
	cacheRead: number;
	/** 没有 Token 的实体没有命中率分母，用 null 表示而不是 0%。 */
	rate: number | null;
}

export interface ActivitySeries {
	tokens: ActivitySeriesChart;
	spend: ActivitySeriesChart;
	hitRate: ActivityRateChart;
	/** 逐实体区间合计，供可排序明细表使用；图中每个实体也各自成段。 */
	entities: ActivitySeriesEntity[];
}

/** 支持绘制堆叠图的 breakdown 维度；providers/model_groups 等维度没有对应 Activity Tab。 */
export type ActivitySeriesDimension = "models" | "api_keys" | "mcp_servers" | "endpoints" | "entities";

interface EntityDaily {
	key: string;
	/** 未去重的展示名；同名实体会在 buildSeries 里追加序号。 */
	rawLabel: string;
	daily: Map<string, SpendMetrics>;
}

interface EntityTotal {
	key: string;
	rawLabel: string;
	daily: Map<string, SpendMetrics>;
	tokens: number;
	spend: number;
	/** 命中率图按缓存读取量排序；分母是上面的 tokens。 */
	cacheRead: number;
}

function emptyChart(): ActivitySeriesChart {
	return { rows: [], categories: [], colors: [], slices: [] };
}

function emptyRateChart(): ActivityRateChart {
	return { rows: [], categories: [], colors: [], slices: [] };
}

function emptySeries(): ActivitySeries {
	return { tokens: emptyChart(), spend: emptyChart(), hitRate: emptyRateChart(), entities: [] };
}

/** 同名实体（例如两个 key 用了同一个别名）必须各自成段，否则会被合并成一根柱子。 */
function uniqueLabel(label: string, used: Map<string, number>): string {
	const seen = used.get(label) ?? 0;
	used.set(label, seen + 1);
	return seen === 0 ? label : `${label} (${seen + 1})`;
}

/**
 * 按某个指标从高到低排实体。
 *
 * 两名相同时按 key 排序，保证同一份数据每次渲染的图例顺序一致。
 */
function rankedBy(entities: EntityTotal[], value: (entity: EntityTotal) => number): EntityTotal[] {
	return [...entities].sort((left, right) => value(right) - value(left) || left.key.localeCompare(right.key));
}

/** 一张图的取数指标。 */
type SeriesMetric = "tokens" | "spend";

/**
 * 一张图收哪些实体。
 *
 * 花费图收全部有用量的实体，花费为 0 的也收：免费模型、以及价格还没落账的请求，都会让实体
 * 带着真实用量却记成 $0。把它们按“花费不大于 0”剔掉，卡片就会理所当然地喊“范围内没有用量”，
 * 而旁边的 Token 图明明画着同一批实体；$0 在这里是一个读数，不是缺席。
 *
 * Token 图仍然只收有 Token 的实体：没有 Token 就没有可画的柱段，多一个名字只会把图例拉长。
 */
function chartEntities(ranked: EntityTotal[], metric: SeriesMetric): EntityTotal[] {
	return metric === "spend" ? ranked : ranked.filter((entity) => entity.tokens > 0);
}

function tokensOf(metrics: SpendMetrics | undefined): number {
	// 后端保证 total = prompt + completion；旧数据或半截响应缺少 total 时按两项之和兜底，
	// 否则命中率会因为分母为 0 被当成“没有数据”。
	if (!metrics) return 0;
	return Math.max(metrics.total_tokens || metrics.prompt_tokens + metrics.completion_tokens, 0);
}

function cacheReadOf(metrics: SpendMetrics | undefined): number {
	// 缓存读取不可能超过全部 token；越界数据按上限计，命中率才不会超过 100%。
	return Math.min(Math.max(metrics?.cache_read_input_tokens ?? 0, 0), tokensOf(metrics));
}

/**
 * 命中率图的实体榜单：只有真正有 token 的实体才画。
 *
 * 按缓存读取量排序，读得越多越靠前；读取量相同按 key 排序，保证同一份数据每次渲染顺序一致。
 */
function rateRanking(entities: EntityTotal[]): EntityTotal[] {
	return rankedBy(
		entities.filter((entity) => entity.tokens > 0),
		(entity) => entity.cacheRead,
	);
}

/**
 * 三张图各自只画有数值的实体，颜色按“先 Token 榜、再花费榜、最后命中率榜”的顺序分配，
 * 同一实体在三张图里同色同名。同一实体只取第一次出现的位置，否则同名 key 会被当成两个
 * 实体顺延出 “(2)” 这样的后缀，图例里出现一个并不存在的重名。
 */
function unionOf(charts: EntityTotal[][]): EntityTotal[] {
	const seen = new Set<string>(),
		union: EntityTotal[] = [];
	for (const chart of charts)
		for (const entity of chart) {
			if (seen.has(entity.key)) continue;
			seen.add(entity.key);
			union.push(entity);
		}
	return union;
}

/**
 * 命中率图按缓存读取量排序：读得越多，这条线越值得先看。
 *
 * 某天没有请求时留空而不是补 0，线在那里断开；只有“有请求但没有命中缓存”才是 0%，
 * 两者混在一起会把没请求的日子画成缓存失效。图例颜色沿用前两张图的分配，同一实体在三张图里同色。
 */
function buildRateChart(
	entities: EntityTotal[],
	dates: string[],
	labels: Map<string, string>,
	colors: Map<string, string>,
): ActivityRateChart {
	const ranked = rateRanking(entities);
	if (ranked.length === 0) return emptyRateChart();
	const rows = dates.map((date) => {
		const row: ChartRow = { date };
		for (const entity of ranked) {
			const metrics = entity.daily.get(date);
			row[labels.get(entity.key)!] = metrics && tokensOf(metrics) > 0 ? cacheHitRate(cacheReadOf(metrics), tokensOf(metrics)) : null;
		}
		return row;
	});
	const slices: ActivityRateSlice[] = ranked.map((entity) => ({
		label: labels.get(entity.key)!,
		color: colors.get(entity.key)!,
		cacheRead: entity.cacheRead,
		tokens: entity.tokens,
		rate: cacheHitRate(entity.cacheRead, entity.tokens),
	}));
	return { rows, categories: slices.map((slice) => slice.label), colors: slices.map((slice) => slice.color), slices };
}

/**
 * 把“实体 → 每日指标”摊平成两张堆叠柱状图。
 *
 * 两个榜单各按自己的指标排序，并集只用来分配颜色：先给 Token 榜的实体排色，再给只在
 * 花费榜出现的实体顺延。每张图的图例与柱段顺序都取自本榜，图内不再合并任何余量。
 * 花费榜与 Token 榜收的实体不完全相同（见 `chartEntities`）：免费实体在花费榜上也是
 * 一条 $0 的系列，因为“有用量、没花钱”正是这张图要回答的问题之一。
 */
/**
 * 把“实体 → 每日指标”摊平成两张堆叠柱状图。
 *
 * 两个榜单各按自己的指标排序，颜色按三张可见图的并集一次分配，同一实体在三张图里
 * 同色同名。逐实体合计同时保存在 `entities` 供明细表使用，不丢原始值。
 * 花费榜与 Token 榜收的实体不完全相同（见 `chartEntities`）：免费实体在花费榜上也是
 * 一条 $0 的系列，因为“有用量、没花钱”正是这张图要回答的问题之一。
 */
function buildSeries(entities: EntityDaily[], dates: string[]): ActivitySeries {
	const totals: EntityTotal[] = entities
		.map((entity) => ({
			key: entity.key,
			rawLabel: entity.rawLabel,
			daily: entity.daily,
			tokens: [...entity.daily.values()].reduce((sum, day) => sum + tokensOf(day), 0),
			spend: [...entity.daily.values()].reduce((sum, day) => sum + day.spend, 0),
			cacheRead: [...entity.daily.values()].reduce((sum, day) => sum + cacheReadOf(day), 0),
		}))
		// 命中率还需要“有 token 但没有缓存读取”的实体：它们的 0% 本身就是结论。
		.filter((entity) => entity.tokens > 0 || entity.spend > 0);
	if (totals.length === 0) return emptySeries();

	const tokenRanked = rankedBy(totals, (entity) => entity.tokens),
		spendRanked = rankedBy(totals, (entity) => entity.spend),
		rateRanked = rateRanking(totals);
	const union = unionOf([tokenRanked, spendRanked, rateRanked]),
		palette = activitySeriesColors(union.length),
		usedLabels = new Map<string, number>(),
		labels = new Map<string, string>(),
		colors = new Map<string, string>();
	union.forEach((entity, index) => {
		labels.set(entity.key, uniqueLabel(entity.rawLabel, usedLabels));
		colors.set(entity.key, palette[index]!);
	});

	const orderedDates = [...new Set(dates)].sort((left, right) => left.localeCompare(right));
	const buildChart = (ranked: EntityTotal[], metric: SeriesMetric): ActivitySeriesChart => {
		const selected = chartEntities(ranked, metric);
		const rows = orderedDates.map((date) => {
			const row: ChartRow = { date };
			for (const entity of selected) {
				const metrics = entity.daily.get(date);
				// 没有用量的日子留空而不是记 0：柱高两者都一样，但悬浮明细要靠它区分
				// “这天没有请求”和“这天有请求、只是记成 $0”。
				row[labels.get(entity.key)!] = metrics ? (metric === "tokens" ? (metrics.total_tokens ?? 0) : metrics.spend) : null;
			}
			return row;
		});
		const slices: ActivitySeriesSlice[] = selected.map((entity) => ({
			label: labels.get(entity.key)!,
			color: colors.get(entity.key)!,
			tokens: entity.tokens,
			spend: entity.spend,
		}));
		return { rows, categories: slices.map((slice) => slice.label), colors: slices.map((slice) => slice.color), slices };
	};

	return {
		tokens: buildChart(tokenRanked, "tokens"),
		spend: buildChart(spendRanked, "spend"),
		hitRate: buildRateChart(totals, orderedDates, labels, colors),
		entities: totals.map((entity) => ({
			label: labels.get(entity.key)!,
			tokens: entity.tokens,
			spend: entity.spend,
			cacheRead: entity.cacheRead,
			rate: entity.tokens > 0 ? cacheHitRate(entity.cacheRead, entity.tokens) : null,
		})),
	};
}

function detailLabel(item: UsageDetailItem, teams: UsageTeam[], keys: boolean, accounts: boolean): string {
	// 后端显式给出展示名时优先于各维度自己的取名规则。
	if (item.label) return item.label;
	if (accounts) return String((item.metadata ?? {})["label"] ?? (item.key || "Unknown Account"));
	if (!keys) return item.key || "Unknown Item";
	const metadata = (item.metadata ?? {}) as { key_alias?: string | null; key_name?: string | null; team_id?: string | null };
	return formatKeyLabel(
		{ key_alias: metadata.key_alias ?? null, key_name: metadata.key_name ?? null, team_id: metadata.team_id ?? null },
		item.key,
		teams,
	);
}

/**
 * 把某维度 detail 响应的实体转成堆叠图（Global 的 Model/Key/MCP/Endpoint Tab）。
 *
 * 数据来自该维度的完整明细：调用方要先把分页取齐（见 `UsageOverviewStore.loadCompleteDetail`），
 * 否则靠后的实体会缺段，柱高对不上当日总量。
 *
 * @param detail - 当前维度 detail 响应；为空时返回空图
 * @param teams - 团队别名，用于 Key 展示
 * @param keys - 当前维度是否为 API Key
 * @param accounts - 当前维度是否为上游账号
 */
export function activitySeries(detail: UsageDetailResponse | null, teams: UsageTeam[], keys: boolean, accounts = false): ActivitySeries {
	if (!detail || detail.items.length === 0) return emptySeries();
	const dates = [...detail.results.map((row) => row.date), ...detail.items.flatMap((item) => item.daily.map((day) => day.date))];
	return activitySeriesFromItems(detail.items, dates, teams, keys, accounts);
}

/**
 * 把一组带日序列的维度实体转成堆叠图；detail 与交叉拆分共用这条路径。
 *
 * 交叉拆分里每个维度本来就是同一实体（当前展开项）的分组，所以这里的 `items` 就是
 * 该维度下的实体列表，日期同样来自这批实体的日序列。
 * @param items - 维度实体，必须覆盖该维度的全部实体
 * @param dates - 用于铺平图表的日期；可重复，内部会去重排序
 * @param teams - 团队别名，用于 Key 展示
 * @param keys - 该维度是否为 API Key
 * @param accounts - 该维度是否为上游账号
 */
export function activitySeriesFromItems(
	items: readonly UsageDetailItem[],
	dates: readonly string[],
	teams: UsageTeam[],
	keys: boolean,
	accounts = false,
): ActivitySeries {
	if (items.length === 0) return emptySeries();
	const entities: EntityDaily[] = items.map((item) => ({
		key: item.key,
		rawLabel: detailLabel(item, teams, keys, accounts),
		daily: new Map(item.daily.map((day) => [day.date, day.metrics])),
	}));
	const allDates = [...dates, ...items.flatMap((item) => item.daily.map((day) => day.date))];
	return buildSeries(entities, allDates);
}

/**
 * 从 full 响应的每日 breakdown 转成堆叠图（Team/Org/User 等实体视图）。
 *
 * 这些页面本来就拿完整响应，breakdown 里已包含全部实体与全部日期，不需要再发
 * 请求；聚合兜底（没有 breakdown）时返回空图，由调用方决定不渲染。
 *
 * @param days - full 响应的每日结果
 * @param dimension - 要着色的维度
 * @param teams - 团队别名，用于 Key 展示
 * @param keys - 当前维度是否为 API Key
 */
export function activityBreakdownSeries(
	days: readonly DailyData[],
	dimension: ActivitySeriesDimension,
	teams: UsageTeam[],
	keys: boolean,
): ActivitySeries {
	if (days.length === 0) return emptySeries();
	const grouped = new Map<string, EntityDaily>();
	for (const day of days) {
		const breakdown = (day.breakdown?.[dimension] ?? {}) as BreakdownMetrics[ActivitySeriesDimension];
		for (const [key, entry] of Object.entries(breakdown)) {
			const entity = grouped.get(key) ?? {
				key: key,
				rawLabel: keys ? keyLabel(entry.metadata, key, teams) : key,
				daily: new Map<string, SpendMetrics>(),
			};
			entity.daily.set(day.date, entry.metrics);
			grouped.set(key, entity);
		}
	}
	return buildSeries(
		[...grouped.values()],
		days.map((day) => day.date),
	);
}

function keyLabel(metadata: unknown, key: string, teams: UsageTeam[]): string {
	const value = (metadata ?? {}) as { key_alias?: string | null; key_name?: string | null; team_id?: string | null };
	return formatKeyLabel(
		{ key_alias: value.key_alias ?? null, key_name: value.key_name ?? null, team_id: value.team_id ?? null },
		key,
		teams,
	);
}

export interface ActivityTooltipRow {
	label: string;
	color: string;
	value: number;
}

/**
 * 命中率图的悬浮明细：只列当天有数据（哪怕就是 0%）的实体，按命中率从高到低。
 * 0% 是结论而不是“没有数据”，所以没有 token 的那天（留空）不列，其余（含 0%）都列。
 */
export function activityRateTooltipRows(chart: ActivityRateChart, row: ChartRow): ActivityTooltipRow[] {
	return chart.categories
		.map((label, index) => ({ label, color: chart.colors[index] ?? "#9ca3af", value: Number(row[label]) }))
		.filter((entry) => row[entry.label] != null && Number.isFinite(entry.value))
		.sort((left, right) => right.value - left.value);
}

/**
 * 堆叠柱状图的悬浮明细：列出当天有记录的全部系列，按数值从大到小；0 也列。
 *
 * 直接复用默认 tooltip 会把整张图的系列全列一遍，鼠标停在空柱子上时尤其吵，所以只列这一天
 * 真的有记录的系列：`buildSeries` 把没有用量的日子留空，这里就能把 $0 的免费用量和“当天没有
 * 请求”分开，读者不会看到一个空提示，也不会看到一堆无关的 0。
 */
export function activityTooltipRows(chart: ActivitySeriesChart, row: ChartRow): ActivityTooltipRow[] {
	return chart.categories
		.map((label, index) => ({ label, color: chart.colors[index] ?? chart.colors[0] ?? "#9ca3af", raw: row[label] }))
		.filter((entry) => entry.raw != null && Number.isFinite(Number(entry.raw)))
		.map((entry) => ({ label: entry.label, color: entry.color, value: Number(entry.raw) }))
		.sort((left, right) => right.value - left.value);
}
