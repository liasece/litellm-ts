/**
 * Usage 日报的纯聚合
 *
 * 这一层只做内存里的分桶与累加：输入是已按权限过滤的 Usage 行，输出是接口响应里的
 * 指标、日序列与交叉拆分。它不碰数据库、不读请求，因此可以被 handler 与查询层同时复用，
 * 也便于单独推演「某一天的柱高是否等于当天总量」这类口径问题。
 *
 * 放在这里而不是留在端点的另一个原因是：这些形状（指标、维度项、交叉拆分）是响应契约，
 * 与 SQL 装载和路由参数解析的生命周期不同，混在一个文件里时改口径容易连带动到查询。
 */

import type { UserAPIKeyAuth } from "../../../types/auth";
import type { DailyActivityEntityField } from "../../../repositories/WebUiSupportRepository";

/** Usage 页面每日活动指标。 */
export interface DailyActivityMetrics {
	/** 花费（美元）。 */
	spend: number;
	/** 输入 token 数。 */
	prompt_tokens: number;
	/** 输出 token 数。 */
	completion_tokens: number;
	/** 命中缓存的输入 token 数。 */
	cache_read_input_tokens: number;
	/** 写入缓存的输入 token 数。 */
	cache_creation_input_tokens: number;
	/** 区间 token 合计。 */
	total_tokens: number;
	/** 成功请求数。 */
	successful_requests: number;
	/** 失败请求数。 */
	failed_requests: number;
	/** 请求数。 */
	api_requests: number;
}
/** 一条已按权限过滤的 Usage 明细行；字段来自原始日志或日汇总表的投影。 */
export interface DailyActivityRow {
	/** 本地日期，形如 `YYYY-MM-DD`。 */
	readonly date: string;
	/** 调用使用的虚拟密钥哈希。 */
	readonly api_key: string;
	/** 原始上游模型 ID。取不到时为 null。 */
	readonly model: string | null;
	/** 客户端请求里的模型组名。取不到时为 null。 */
	readonly model_group: string | null;
	/** 上游 provider 标识。取不到时为 null。 */
	readonly custom_llm_provider: string | null;
	/** 带命名空间的 MCP 工具名。取不到时为 null。 */
	readonly mcp_namespaced_tool_name: string | null;
	/** 请求命中的接口路径。取不到时为 null。 */
	readonly endpoint: string | null;
	/** 输入 token 数。取不到时为 null。 */
	readonly prompt_tokens: number | null;
	/** 输出 token 数。取不到时为 null。 */
	readonly completion_tokens: number | null;
	/** 命中缓存的输入 token 数。取不到时为 null。 */
	readonly cache_read_input_tokens: number | null;
	/** 写入缓存的输入 token 数。取不到时为 null。 */
	readonly cache_creation_input_tokens: number | null;
	/** 花费（美元）。取不到时为 null。 */
	readonly spend: number | null;
	/** 请求数。取不到时为 null。 */
	readonly api_requests: number | null;
	/** 成功请求数。取不到时为 null。 */
	readonly successful_requests: number | null;
	/** 失败请求数。取不到时为 null。 */
	readonly failed_requests: number | null;
	/** Usage 账号维度：`subscription:<id>` / `credential:<name>` / `key:<hash>` / `unattributed`。 */
	readonly upstream_account_key?: string | null;
	/** 账号种类；unassociated/unattributed 时为空。 */
	readonly upstream_account_kind?: string | null;
	/** 订阅账号 ID 或 Credential 名。 */
	readonly upstream_account_id?: string | null;
	/** 该分组命中的一个 key 指纹，仅用于调试/兜底。 */
	readonly upstream_key_hash?: string | null;
	/** 该分组在本区间内实际出现的全部 key 指纹。 */
	readonly upstream_key_hashes?: readonly string[];
	readonly [key: string]: unknown;
}
/** Usage 路由的实体维度配置：决定按哪一列聚合，以及请求里过滤参数的名字。 */
export interface DailyActivityRouteConfig {
	/** 该路由按哪一列做实体维度。 */
	readonly entityField: DailyActivityEntityField;
	/** 多值过滤参数名。 */
	readonly filterParam: string;
	/** 单实体过滤参数名。 */
	readonly singleFilterParam?: string;
	/** 排除项过滤参数名。 */
	readonly excludeFilterParam?: string;
}
/** Key 的别名、名称与团队；Key 已删除或查不到时字段为 null。 */
export interface DailyActivityKeyMetadata extends Record<string, unknown> {
	/** 密钥别名。取不到时为 null。 */
	readonly key_alias: string | null;
	/** 密钥名称。取不到时为 null。 */
	readonly key_name: string | null;
	/** 所属团队 ID。取不到时为 null。 */
	readonly team_id: string | null;
}
/** 一批 Usage 行按 api_key 索引的元数据，缺失项由 getDailyActivityKeyMetadata 兜底。 */
export type DailyActivityKeyMetadataMap = ReadonlyMap<string, DailyActivityKeyMetadata>;
/** 一个维度取值的指标与嵌套 Key 明细，构成 full 响应的 breakdown 节点。 */
export interface DailyActivityBreakdownEntry {
	/** 该节点的指标。 */
	readonly metrics: DailyActivityMetrics;
	/** 该节点的附加标识，例如密钥别名与团队。 */
	readonly metadata: Record<string, unknown>;
	/** 按密钥再拆一层的节点。 */
	readonly api_key_breakdown: Record<string, DailyActivityBreakdownEntry>;
}
/** full/summary/detail 共用的区间总量与分页元数据。 */
export interface DailyActivityMetadata {
	/** 区间总花费。 */
	readonly total_spend: number;
	/** 区间输入 token 合计。 */
	readonly total_prompt_tokens: number;
	/** 区间输出 token 合计。 */
	readonly total_completion_tokens: number;
	/** 区间 token 合计。 */
	readonly total_tokens: number;
	/** 区间请求数合计。 */
	readonly total_api_requests: number;
	/** 区间成功请求数合计。 */
	readonly total_successful_requests: number;
	/** 区间失败请求数合计。 */
	readonly total_failed_requests: number;
	/** 区间缓存命中 token 合计。 */
	readonly total_cache_read_input_tokens: number;
	/** 区间缓存写入 token 合计。 */
	readonly total_cache_creation_input_tokens: number;
	/** 总页数。 */
	readonly total_pages: number;
	/** 是否还有下一页。 */
	readonly has_more: boolean;
	/** 当前页码，从 1 开始。 */
	readonly page: number;
}
/** 未指定 view 时的兼容响应：逐日指标加各维度 breakdown。 */
export interface DailyActivityResponse {
	/** 逐日指标，按日期降序。 */
	readonly results: Array<{
		readonly date: string;
		readonly metrics: DailyActivityMetrics;
		readonly breakdown: {
			readonly mcp_servers: Record<string, DailyActivityBreakdownEntry>;
			readonly models: Record<string, DailyActivityBreakdownEntry>;
			readonly model_groups: Record<string, DailyActivityBreakdownEntry>;
			readonly providers: Record<string, DailyActivityBreakdownEntry>;
			readonly endpoints: Record<string, DailyActivityBreakdownEntry>;
			readonly api_keys: Record<string, DailyActivityBreakdownEntry>;
			readonly entities: Record<string, DailyActivityBreakdownEntry>;
		};
	}>;
	/** 该节点的附加标识，例如密钥别名与团队。 */
	readonly metadata: DailyActivityMetadata;
}

/** Usage 页面按需加载的聚合维度；full 保留原响应供旧客户端与导出使用。 */
export type DailyActivityDetailView =
	| "models"
	| "model_groups"
	| "providers"
	| "api_keys"
	| "mcp_servers"
	| "endpoints"
	| "entities"
	| "upstream_accounts";
/** 请求可选视图；full 保持旧客户端兼容，summary 与各维度 detail 供页面按需加载。 */
export type DailyActivityView = "full" | "summary" | DailyActivityDetailView;
/** 单日指标；summary 与 detail 的 results 用这个形状。 */
export interface DailyActivityDayMetrics {
	/** 本地日期，形如 `YYYY-MM-DD`。 */
	readonly date: string;
	/** 该节点的指标。 */
	readonly metrics: DailyActivityMetrics;
}
/** 某个维度一个取值的区间总量。 */
export interface DailyActivityDimensionItem {
	/** 该维度上的实体标识。 */
	readonly key: string;
	/** 该节点的指标。 */
	readonly metrics: DailyActivityMetrics;
	/** 该节点的附加标识，例如密钥别名与团队。 */
	readonly metadata?: Record<string, unknown>;
}
/** detail 的实体项：区间总量、日序列与 Top 关联项。 */
export interface DailyActivityDetailItem extends DailyActivityDimensionItem {
	/** 该实体的逐日指标。 */
	readonly daily: DailyActivityDayMetrics[];
	/** 该实体下花费最高的密钥。 */
	readonly top_api_keys?: DailyActivityDimensionItem[];
	/** 该实体下花费最高的模型。 */
	readonly top_models?: DailyActivityDimensionItem[];
	/** 展示名；只有并项（如交叉图里的 Other）需要，缺省时由客户端按维度规则取 key/metadata。 */
	readonly label?: string;
}
/** summary 视图的响应形状。 */
export interface DailyActivitySummaryResponse {
	/** 响应视图标识。 */
	readonly view: "summary";
	/** 逐日指标，按日期降序。 */
	readonly results: DailyActivityDayMetrics[];
	/** 各维度在区间内的榜单。 */
	readonly dimensions: {
		readonly models: DailyActivityDimensionItem[];
		readonly model_groups: DailyActivityDimensionItem[];
		readonly providers: DailyActivityDimensionItem[];
		readonly api_keys: DailyActivityDimensionItem[];
		readonly mcp_servers: DailyActivityDimensionItem[];
		readonly endpoints: DailyActivityDimensionItem[];
		readonly entities: DailyActivityDimensionItem[];
	};
	/** 该节点的附加标识，例如密钥别名与团队。 */
	readonly metadata: DailyActivityMetadata;
}
/** 某一维度的分页明细响应。 */
export interface DailyActivityDetailResponse {
	/** 响应视图标识。 */
	readonly view: DailyActivityDetailView;
	/** 逐日指标，按日期降序。 */
	readonly results: DailyActivityDayMetrics[];
	/** 当前页的实体项，按花费降序。 */
	readonly items: DailyActivityDetailItem[];
	/** 该节点的附加标识，例如密钥别名与团队。 */
	readonly metadata: DailyActivityMetadata & {
		readonly total_count: number;
	};
	/** 请求带 `cross=1` 时，同一批行在其它维度上的每日分组；见 `buildDailyActivityCross`。 */
	readonly cross?: DailyActivityCrossBreakdown;
}

/** 交叉图可以拆分的方向；不含 model_groups/providers，那是汇总页的榜单，不在这组实体视图里。 */
export const DAILY_ACTIVITY_CROSS_DIMENSIONS = ["models", "api_keys", "endpoints", "upstream_accounts"] as const;
/** 交叉图可以拆分的维度。 */
export type DailyActivityCrossDimension = (typeof DAILY_ACTIVITY_CROSS_DIMENSIONS)[number];

/**
 * 交叉图每个维度最多单独画多少段，其余并成一条 Other。
 *
 * 交叉拆分的基数不受控：一个模型可能被上百个 Key 调用，而图不能分页。截断时保留花费最高的
 * 前几段并把余量合并，柱高因此仍然是当天总量；与按花费排序的分页截断不同，这里是显式并项，
 * 图例与提示都写着 `Other (N)`，读者不会把它误当某个实体。
 */
export const DAILY_ACTIVITY_CROSS_MAX_SERIES = 12;

/** 某个请求的交叉拆分开关。 */
export interface DailyActivityCrossOptions {
	/** 是否请求了交叉拆分。 */
	readonly requested: boolean;
	/** 允许的交叉维度（已排除当前视图与无权限的账号维度）。 */
	readonly dimensions: readonly DailyActivityCrossDimension[];
}
/** 按维度给出的交叉每日分组；请求未开启 cross 时不出现。 */
export type DailyActivityCrossBreakdown = Partial<Record<DailyActivityCrossDimension, DailyActivityDetailItem[]>>;
/** handler 可能返回的三种响应形状。 */
export type DailyActivityResponsePayload = DailyActivityResponse | DailyActivitySummaryResponse | DailyActivityDetailResponse;
/** 生成全零指标，作为累加起点。 */
export function makeDailyActivityMetrics(): DailyActivityMetrics {
	return {
		spend: 0,
		prompt_tokens: 0,
		completion_tokens: 0,
		cache_read_input_tokens: 0,
		cache_creation_input_tokens: 0,
		total_tokens: 0,
		successful_requests: 0,
		failed_requests: 0,
		api_requests: 0,
	};
}
/**
 * 把一行的用量累加进指标。
 * @param metrics - 接收累加的指标
 * @param row - 待累加的 Usage 行
 */
export function addDailyActivityMetrics(metrics: DailyActivityMetrics, row: DailyActivityRow): void {
	const promptTokens = row.prompt_tokens ?? 0;
	const completionTokens = row.completion_tokens ?? 0;
	metrics.spend += row.spend ?? 0;
	metrics.prompt_tokens += promptTokens;
	metrics.completion_tokens += completionTokens;
	metrics.cache_read_input_tokens += row.cache_read_input_tokens ?? 0;
	metrics.cache_creation_input_tokens += row.cache_creation_input_tokens ?? 0;
	metrics.total_tokens += promptTokens + completionTokens;
	metrics.successful_requests += row.successful_requests ?? 0;
	metrics.failed_requests += row.failed_requests ?? 0;
	metrics.api_requests += row.api_requests ?? 0;
}

/**
 * 合并两份已算好的指标；用于把交叉图里被截断的余量并成一条 Other。
 * @param target - 接收累加的指标
 * @param source - 被合并进来的指标
 */
export function mergeDailyActivityMetrics(target: DailyActivityMetrics, source: DailyActivityMetrics): void {
	target.spend += source.spend;
	target.prompt_tokens += source.prompt_tokens;
	target.completion_tokens += source.completion_tokens;
	target.cache_read_input_tokens += source.cache_read_input_tokens;
	target.cache_creation_input_tokens += source.cache_creation_input_tokens;
	target.total_tokens += source.total_tokens;
	target.successful_requests += source.successful_requests;
	target.failed_requests += source.failed_requests;
	target.api_requests += source.api_requests;
}
/**
 * 构造 Key 元数据，缺省字段为 null。
 * @param keyAlias - 密钥别名
 * @param keyName - 密钥名称
 * @param teamId - 所属团队 ID
 */
export function makeDailyActivityKeyMetadata(
	keyAlias: string | null = null,
	keyName: string | null = null,
	teamId: string | null = null,
): DailyActivityKeyMetadata {
	return { key_alias: keyAlias, key_name: keyName, team_id: teamId };
}
/**
 * 构造空的 breakdown 节点。
 * @param metadata - 该节点的附加标识
 */
export function makeDailyActivityBreakdownEntry(metadata: Record<string, unknown> = {}): DailyActivityBreakdownEntry {
	return { metrics: makeDailyActivityMetrics(), metadata: metadata, api_key_breakdown: {} };
}
/**
 * 取 Key 元数据；缺省时返回空元数据兜底。
 * @param metadataMap - 已装载的 Key 元数据
 * @param apiKey - 待查询的密钥哈希
 */
export function getDailyActivityKeyMetadata(metadataMap: DailyActivityKeyMetadataMap, apiKey: string): DailyActivityKeyMetadata {
	return metadataMap.get(apiKey) ?? makeDailyActivityKeyMetadata();
}
/**
 * 把一行分别累加到 api_keys 与各维度 breakdown。
 * @param breakdown - 该日期的 breakdown 节点
 * @param row - 待累加的 Usage 行
 * @param entityField - 实体维度的列名
 * @param keyMetadataMap - 已装载的 Key 元数据
 */
export function addDailyActivityBreakdown(
	breakdown: DailyActivityResponse["results"][number]["breakdown"],
	row: DailyActivityRow,
	entityField: DailyActivityEntityField,
	keyMetadataMap: DailyActivityKeyMetadataMap,
): void {
	const keyMetadata = getDailyActivityKeyMetadata(keyMetadataMap, row.api_key);
	const apiKeyEntry = breakdown.api_keys[row.api_key] ?? makeDailyActivityBreakdownEntry(keyMetadata);
	addDailyActivityMetrics(apiKeyEntry.metrics, row);
	breakdown.api_keys[row.api_key] = apiKeyEntry;

	const dimensions: ReadonlyArray<readonly [Exclude<keyof typeof breakdown, "api_keys">, string | null]> = [
		["models", row.model],
		["model_groups", row.model_group],
		["providers", row.custom_llm_provider],
		["mcp_servers", row.mcp_namespaced_tool_name],
		["endpoints", row.endpoint],
		["entities", typeof row[entityField] === "string" ? row[entityField] : null],
	];
	for (const [dimension, value] of dimensions) {
		if (!value) {
			continue;
		}
		const entries = breakdown[dimension];
		const entry = entries[value] ?? makeDailyActivityBreakdownEntry();
		addDailyActivityMetrics(entry.metrics, row);
		const nestedKeyEntry = entry.api_key_breakdown[row.api_key] ?? makeDailyActivityBreakdownEntry(keyMetadata);
		addDailyActivityMetrics(nestedKeyEntry.metrics, row);
		entry.api_key_breakdown[row.api_key] = nestedKeyEntry;
		entries[value] = entry;
	}
}
/**
 * 按日期聚合出 full 响应需要的逐日 breakdown。
 * @param rows - 已按权限过滤的 Usage 行
 * @param entityField - 实体维度的列名
 * @param keyMetadataMap - 已装载的 Key 元数据
 */
export function aggregateDailyActivityRows(
	rows: readonly DailyActivityRow[],
	entityField: DailyActivityEntityField,
	keyMetadataMap: DailyActivityKeyMetadataMap,
): DailyActivityResponse["results"] {
	const grouped = new Map<string, DailyActivityResponse["results"][number]>();
	for (const row of rows) {
		let daily = grouped.get(row.date);
		if (!daily) {
			daily = {
				date: row.date,
				metrics: makeDailyActivityMetrics(),
				breakdown: {
					mcp_servers: {},
					models: {},
					model_groups: {},
					providers: {},
					endpoints: {},
					api_keys: {},
					entities: {},
				},
			};
			grouped.set(row.date, daily);
		}
		addDailyActivityMetrics(daily.metrics, row);
		addDailyActivityBreakdown(daily.breakdown, row, entityField, keyMetadataMap);
	}
	return [...grouped.values()].sort((left, right) => right.date.localeCompare(left.date));
}
/** handler 收到的请求形状；只需要查询参数与认证主体。 */
export interface DailyActivityRequest {
	/** 原始查询参数，由解析函数按需取值。 */
	readonly query: Record<string, unknown>;
	/** 认证主体；缺省表示未带凭据。 */
	readonly auth?: UserAPIKeyAuth;
}

/** 本地时区原始日志聚合的范围与投影开关。 */
export interface DailyActivityLocalQueryOptions {
	/** 本地起始日（含）。 */
	readonly startDay: string;
	/** 本地结束日（含）。 */
	readonly endDay: string;
	/** 是否投影 endpoint 小列。 */
	readonly includeEndpoint: boolean;
	/** 是否 join 上游账号关联表并返回账号维度。 */
	readonly includeUpstreamAccount: boolean;
}

/** summary 保持原有 7 个维度；账号只是明细视图，不扩大 summary 契约。 */
export const DAILY_ACTIVITY_SUMMARY_VIEWS = [
	"models",
	"model_groups",
	"providers",
	"api_keys",
	"mcp_servers",
	"endpoints",
	"entities",
] as const satisfies readonly Exclude<DailyActivityDetailView, "upstream_accounts">[];
/** detail 允许的视图集合：summary 的七个维度再加账号维度。 */
export const DAILY_ACTIVITY_DETAIL_VIEWS = [
	...DAILY_ACTIVITY_SUMMARY_VIEWS,
	"upstream_accounts",
] as const satisfies readonly DailyActivityDetailView[];

/**
 * 返回某个维度对应的字段值；空值不生成 breakdown，避免 UI 出现 "-" 分组。
 * @param row - 已按权限过滤的 Usage 行
 * @param dimension - 目标维度
 * @param entityField - 当前路由的主实体字段
 */
export function dailyActivityDimensionValue(
	row: DailyActivityRow,
	dimension: DailyActivityDetailView,
	entityField: DailyActivityEntityField,
): string | null {
	switch (dimension) {
		case "models":
			return row.model;
		case "model_groups":
			return row.model_group;
		case "providers":
			return row.custom_llm_provider;
		case "api_keys":
			return row.api_key;
		case "mcp_servers":
			return row.mcp_namespaced_tool_name;
		case "endpoints":
			return row.endpoint;
		case "upstream_accounts":
			// 历史日汇总行没有 key 事实；缺省归到 unattributed，而不是从视图里消失。
			return row.upstream_account_key || "unattributed";
		case "entities": {
			const value = row[entityField];
			return typeof value === "string" ? value : null;
		}
		default:
			return null;
	}
}

/**
 * 按本地日期汇总总量；summary 的 results 只需要 metrics，不再复制 breakdown。
 * @param rows - 已按权限过滤的 Usage 行
 */
export function aggregateDailyActivityDays(rows: readonly DailyActivityRow[]): DailyActivityDayMetrics[] {
	const grouped = new Map<string, DailyActivityDayMetrics>();
	for (const row of rows) {
		const day = grouped.get(row.date) ?? { date: row.date, metrics: makeDailyActivityMetrics() };
		addDailyActivityMetrics(day.metrics, row);
		grouped.set(row.date, day);
	}
	return [...grouped.values()].sort((left, right) => right.date.localeCompare(left.date));
}
/**
 * 维度项排序：花费降序，同额按 key 升序。
 * @param left - 参与比较的维度项
 * @param right - 参与比较的维度项
 */
export function compareDailyActivityItems(left: DailyActivityDimensionItem, right: DailyActivityDimensionItem): number {
	return right.metrics.spend - left.metrics.spend || left.key.localeCompare(right.key);
}

/**
 * 聚合一个维度的全区间总量；summary 用它生成 Top Model/Provider/Key 的排序输入。
 * @param rows - 已按权限过滤的 Usage 行
 * @param dimension - 目标维度
 * @param entityField - 当前路由的主实体字段
 * @param keyMetadataMap - Key 别名/团队元数据
 */
export function aggregateDailyActivityDimensionTotals(
	rows: readonly DailyActivityRow[],
	dimension: DailyActivityDetailView,
	entityField: DailyActivityEntityField,
	keyMetadataMap: DailyActivityKeyMetadataMap,
): DailyActivityDimensionItem[] {
	const grouped = new Map<string, { metrics: DailyActivityMetrics; metadata?: Record<string, unknown> }>();
	for (const row of rows) {
		const key = dailyActivityDimensionValue(row, dimension, entityField);
		if (!key) {
			continue;
		}
		const item = grouped.get(key) ?? {
			metrics: makeDailyActivityMetrics(),
			metadata: dimension === "api_keys" ? getDailyActivityKeyMetadata(keyMetadataMap, key) : undefined,
		};
		addDailyActivityMetrics(item.metrics, row);
		grouped.set(key, item);
	}
	return [...grouped.entries()]
		.map(([key, item]) => ({ key: key, metrics: item.metrics, metadata: item.metadata }))
		.sort(compareDailyActivityItems);
}
/** detail 聚合的中间态：按日与 Top 关联项分桶的指标。 */
export interface MutableDailyActivityDetailItem {
	/** 该节点的指标。 */
	readonly metrics: DailyActivityMetrics;
	/** 该实体的逐日指标。 */
	readonly daily: Map<string, DailyActivityMetrics>;
	/** 聚合中间态：按密钥分桶的指标。 */
	readonly topApiKeys: Map<string, DailyActivityMetrics>;
	/** 聚合中间态：按模型分桶的指标。 */
	readonly topModels: Map<string, DailyActivityMetrics>;
	/** 该账号在区间内实际出现过的 key 指纹。 */
	readonly keyHashes: Set<string>;
	/** 该账号在区间内实际使用的 provider。 */
	readonly providers: Set<string>;
}

/**
 * 交叉图里按维度累积的中间态；与明细项的差别是没有 Top 关联项，只保留日序列。
 */
export interface MutableDailyActivityCrossItem {
	/** 该节点的指标。 */
	readonly metrics: DailyActivityMetrics;
	/** 该实体的逐日指标。 */
	readonly daily: Map<string, DailyActivityMetrics>;
	/** 账号维度用于补展示名（key 指纹与 provider），其它维度为空。 */
	readonly keyHashes: Set<string>;
	/** 该实体涉及的 provider 集合。 */
	readonly providers: Set<string>;
}

/**
 * 把截断后的余量并成一条 Other。
 *
 * 传入的 items 已按花费降序，保留前 N-1 名，其余累加成 `__other`；日序列同样合并，
 * 所以图上任意一天的柱高仍等于该天的总量。余量里的实体身份不再出现在响应里，
 * 只留数量交给图例文案。
 * @param dimension - 当前交叉维度，决定 Other 的 metadata 形状
 * @param items - 已按花费排序的分组
 */
export function limitDailyActivityCrossSeries(
	dimension: DailyActivityCrossDimension,
	items: DailyActivityDetailItem[],
): DailyActivityDetailItem[] {
	if (items.length <= DAILY_ACTIVITY_CROSS_MAX_SERIES) {
		return items;
	}
	const kept = items.slice(0, DAILY_ACTIVITY_CROSS_MAX_SERIES - 1);
	const others = items.slice(DAILY_ACTIVITY_CROSS_MAX_SERIES - 1);
	const metrics = makeDailyActivityMetrics();
	const daily = new Map<string, DailyActivityMetrics>();
	for (const item of others) {
		mergeDailyActivityMetrics(metrics, item.metrics);
		for (const day of item.daily) {
			const merged = daily.get(day.date) ?? makeDailyActivityMetrics();
			mergeDailyActivityMetrics(merged, day.metrics);
			daily.set(day.date, merged);
		}
	}
	return [
		...kept,
		{
			key: "__other",
			label: `Other (${others.length})`,
			metrics: metrics,
			metadata: dimension === "api_keys" ? makeDailyActivityKeyMetadata() : undefined,
			daily: [...daily.entries()]
				.map(([date, value]) => ({ date: date, metrics: value }))
				.sort((left, right) => left.date.localeCompare(right.date)),
		},
	];
}
