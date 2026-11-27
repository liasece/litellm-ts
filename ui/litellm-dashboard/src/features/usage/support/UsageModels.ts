export interface SpendMetrics {
	spend: number;
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
	api_requests: number;
	successful_requests: number;
	failed_requests: number;
	cache_read_input_tokens: number;
	cache_creation_input_tokens: number;
}
export interface KeyMetadata {
	key_alias: string | null;
	key_name?: string | null;
	team_id: string | null;
	tags?: { tag: string; usage: number }[];
}
export interface KeyMetricWithMetadata {
	metrics: SpendMetrics;
	metadata: KeyMetadata;
}
export interface MetricWithMetadata {
	metrics: SpendMetrics;
	metadata: Record<string, unknown>;
	api_key_breakdown: Record<string, KeyMetricWithMetadata>;
}
export interface BreakdownMetrics {
	models: Record<string, MetricWithMetadata>;
	model_groups: Record<string, MetricWithMetadata>;
	mcp_servers: Record<string, MetricWithMetadata>;
	providers: Record<string, MetricWithMetadata>;
	api_keys: Record<string, KeyMetricWithMetadata>;
	entities: Record<string, MetricWithMetadata>;
	endpoints: Record<string, MetricWithMetadata>;
}
export interface DailyData {
	date: string;
	metrics: SpendMetrics;
	breakdown: BreakdownMetrics;
}
export interface UsageMetadata {
	total_spend: number;
	total_prompt_tokens: number;
	total_completion_tokens: number;
	total_tokens: number;
	total_api_requests: number;
	total_successful_requests: number;
	total_failed_requests: number;
	total_cache_read_input_tokens: number;
	total_cache_creation_input_tokens: number;
	total_pages: number;
	has_more: boolean;
	page: number;
	[key: string]: unknown;
}
export interface DailyActivityResponse {
	results: DailyData[];
	metadata: UsageMetadata;
}
export type UsageDetailView =
	| "models"
	| "model_groups"
	| "providers"
	| "api_keys"
	| "mcp_servers"
	| "endpoints"
	| "entities"
	| "upstream_accounts";
export interface UsageDayMetrics {
	date: string;
	metrics: SpendMetrics;
	[key: string]: unknown;
}
export interface UsageDimensionItem {
	key: string;
	metrics: SpendMetrics;
	metadata?: Record<string, unknown>;
	/** 后端给出的展示名；只有并项（交叉图里的 Other）会带，缺省时按维度规则从 key/metadata 取。 */
	label?: string;
}
export interface UsageDetailItem extends UsageDimensionItem {
	daily: UsageDayMetrics[];
	top_api_keys?: UsageDimensionItem[];
	top_models?: UsageDimensionItem[];
}
/** 交叉拆分能走的方向；后端只返回其中一部分（排除当前视图与无权限的账号维度）。 */
export type UsageCrossDimension = "models" | "api_keys" | "endpoints" | "upstream_accounts";
export type UsageCrossBreakdown = Partial<Record<UsageCrossDimension, UsageDetailItem[]>>;
export interface UsageSummaryResponse {
	view: "summary";
	results: UsageDayMetrics[];
	dimensions: Record<Exclude<UsageDetailView, "upstream_accounts">, UsageDimensionItem[]>;
	metadata: UsageMetadata;
}
export interface UsageDetailResponse {
	view: UsageDetailView;
	results: UsageDayMetrics[];
	items: UsageDetailItem[];
	metadata: UsageMetadata & { total_count: number };
	/** 请求带 cross 时，同一实体在其它维度上的每日分组。 */
	cross?: UsageCrossBreakdown;
}
export interface TopApiKeyData {
	api_key: string;
	key_alias: string | null;
	key_name?: string | null;
	team_id: string | null;
	spend: number;
	requests: number;
	tokens: number;
}
export interface TopModelData {
	model: string;
	spend: number;
	requests: number;
	successful_requests: number;
	failed_requests: number;
	tokens: number;
	metrics: SpendMetrics;
}
/** 上游账号的展示种类；unassociated 是未关联到账号的 inline key。 */
export type UpstreamAccountKind = "subscription" | "credential" | "unassociated" | "unattributed";

export interface ModelActivityData {
	label: string;
	total_requests: number;
	total_successful_requests: number;
	total_failed_requests: number;
	total_cache_read_input_tokens: number;
	total_cache_creation_input_tokens: number;
	total_tokens: number;
	prompt_tokens: number;
	completion_tokens: number;
	total_spend: number;
	top_api_keys: TopApiKeyData[];
	top_models: TopModelData[];
	daily_data: { date: string; metrics: SpendMetrics }[];
	/** 账号维度专用；其它维度保持 undefined，模板据此决定是否渲染徽标。 */
	accountKind?: UpstreamAccountKind;
	provider?: string;
	providers?: string[];
	keyCount?: number;
	trashed?: boolean;
	deleted?: boolean;
}
export type EntityType = "organization" | "team" | "customer" | "tag" | "agent" | "user";
export type UsageView = "global" | EntityType;
export interface EntityOption {
	label: string;
	value: string;
}
export interface UsageTeam {
	team_id: string;
	team_alias?: string | null;
}
export interface UsageQuery {
	from: Date;
	to: Date;
	entity: "global" | EntityType;
	selected: string[];
}
export interface UsageApi {
	page(query: UsageQuery, page: number, signal?: AbortSignal): Promise<DailyActivityResponse>;
	aggregated(query: UsageQuery, signal?: AbortSignal): Promise<DailyActivityResponse>;
}
/** detail 的额外范围：按实体收敛到一行，并顺带要求其它维度的交叉拆分。 */
export interface UsageDetailScope {
	entity: string;
	cross?: boolean;
}
export interface UsageInsightsApi {
	summary(query: UsageQuery, signal?: AbortSignal): Promise<UsageSummaryResponse>;
	detail(
		query: UsageQuery,
		view: UsageDetailView,
		page: number,
		signal?: AbortSignal,
		scope?: UsageDetailScope,
	): Promise<UsageDetailResponse>;
	full(query: UsageQuery, signal?: AbortSignal): Promise<DailyActivityResponse>;
}
export interface ModelRanking {
	key: string;
	spend: number;
	requests: number;
	successful_requests: number;
	failed_requests: number;
	tokens: number;
	metrics: SpendMetrics;
}
export interface ProviderRanking {
	provider: string;
	spend: number;
	requests: number;
	successful_requests: number;
	failed_requests: number;
	tokens: number;
	metrics: SpendMetrics;
}
export interface KeyRanking {
	api_key: string;
	key_alias: string;
	tags: { tag: string; usage: number }[];
	spend: number;
}
