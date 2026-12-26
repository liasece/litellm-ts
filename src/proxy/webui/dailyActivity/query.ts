/**
 * Usage 日报的数据装载与参数解析
 *
 * 这里负责把 HTTP 查询参数翻译成仓储过滤条件，并把两类来源（近期原始日志与历史日汇总）
 * 读成同一种行形状。鉴权范围的裁剪也在这里完成：仓储只接收「已限定的实体或 Key」，
 * 因此角色规则集中在本文件，改权限时不需要动 SQL。
 *
 * 与聚合层分开，是因为装载关心数据来源、时区和缓存键，聚合只关心口径；混在一起时
 * 一次口径调整容易顺手改到查询范围，反过来也一样。本层只向下依赖仓储与 spend 模块。
 */

import { ApiError } from "../../../core/api/ApiError";
import { logger } from "../logging";
import type { DrizzleDb } from "../../../core/db/Database";
import { isUsageAdmin } from "../../../spend/UsageQuery";
import { localDateForTimestamp, type DailyActivityTimezone } from "../../../spend/DailyActivityTimezone";
import { loadUpstreamAccountIdentities, upstreamAccountIdentityKey } from "../../../spend/UpstreamAccountMetadata";
import {
	webUiSupportRepositoryFor,
	type DailyActivityAuthScope,
	type DailyActivityFilters,
} from "../../../repositories/WebUiSupportRepository";
import {
	DAILY_ACTIVITY_CROSS_DIMENSIONS,
	DAILY_ACTIVITY_DETAIL_VIEWS,
	makeDailyActivityKeyMetadata,
	type DailyActivityCrossOptions,
	type DailyActivityKeyMetadata,
	type DailyActivityKeyMetadataMap,
	type DailyActivityLocalQueryOptions,
	type DailyActivityRequest,
	type DailyActivityRouteConfig,
	type DailyActivityRow,
	type DailyActivityView,
} from "./aggregation";

/**
 * 解析逗号分隔的查询参数列表；空值返回空数组。
 * @param value - 原始查询参数
 */
export function parseDailyActivityList(value: unknown): string[] {
	if (typeof value !== "string" || value.length === 0) {
		return [];
	}
	return value
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
}
/**
 * 解析正整数分页参数；非法值回退到 fallback。
 * @param value - 原始查询参数
 * @param fallback - 非法时的兜底值
 */
export function parseDailyActivityPage(value: unknown, fallback: number): number {
	const parsed = typeof value === "string" ? Number.parseInt(value, 10) : Number.NaN;
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 把请求参数折算成 Usage 查询的过滤条件，并在这里完成鉴权范围裁剪。
 *
 * 权限判断留在业务层：仓储只接收「已限定的实体或 Key」。管理员之外的角色按维度锁定
 * 自己的用户/团队/组织；都没有时退到「只看自己的 Key」，再没有则拒绝请求。
 * @param config - 当前 Usage 路由的实体配置
 * @param req - HTTP 请求及认证主体
 * @param startDate - 起始日（含）
 * @param endDate - 结束日
 * @param endExclusive - true 时只取 endDate 之前
 * @throws {ApiError} 未认证或没有可用 Usage 范围时拒绝查询
 */
export function buildDailyActivityFilters(
	config: DailyActivityRouteConfig,
	req: DailyActivityRequest,
	startDate: string,
	endDate: string,
	endExclusive: boolean,
): DailyActivityFilters {
	const auth = req.auth;
	if (!auth) {
		throw ApiError.unauthorized("Authentication required");
	}
	let authScope: DailyActivityAuthScope | undefined;
	if (!isUsageAdmin(auth)) {
		if (config.entityField === "user_id" && auth.user_id) {
			authScope = { entityId: auth.user_id };
		} else if (config.entityField === "team_id" && auth.team_id) {
			authScope = { entityId: auth.team_id };
		} else if (config.entityField === "organization_id" && auth.user_role === "org_admin" && auth.organization_id) {
			authScope = { entityId: auth.organization_id };
		} else if (auth.token) {
			authScope = { apiKey: auth.token };
		} else {
			throw ApiError.forbidden("No accessible usage scope");
		}
	}
	const singleEntityId = config.singleFilterParam ? req.query[config.singleFilterParam] : undefined;
	const search = req.query["api_key_search"] ?? req.query["key_alias"] ?? req.query["q"];
	const model = req.query["model"];
	return {
		startDate: startDate,
		endDate: endDate,
		endExclusive: endExclusive,
		authScope: authScope,
		entityIds: parseDailyActivityList(req.query[config.filterParam]),
		singleEntityId: typeof singleEntityId === "string" && singleEntityId.length > 0 ? singleEntityId : undefined,
		excludeEntityIds: config.excludeFilterParam ? parseDailyActivityList(req.query[config.excludeFilterParam]) : [],
		model: typeof model === "string" && model.length > 0 ? model : undefined,
		apiKeys: parseDailyActivityList(req.query["api_key"]),
		// 与 Python `ui_view` 一致保留 LIKE 包含匹配；转义用户输入里的通配符。
		keySearchPattern: typeof search === "string" && search.trim() ? `%${search.trim().replace(/[\\%_]/g, "\\$&")}%` : undefined,
	};
}

// 同一批已按权限隔离的查询行才可合并。别名和归属会独立变化，只共享在途请求。
const pendingKeyMetadata = new WeakMap<readonly DailyActivityRow[], { db: DrizzleDb; read: Promise<DailyActivityKeyMetadataMap> }>();

/**
 * 与同一份原始行的并发读取共享当前密钥归属。
 * @param db - 数据库连接
 * @param rows - 已按授权范围筛选的行
 */
export function loadDailyActivityKeyMetadata(db: DrizzleDb, rows: readonly DailyActivityRow[]): Promise<DailyActivityKeyMetadataMap> {
	const pending = pendingKeyMetadata.get(rows);
	if (pending?.db === db) {
		return pending.read;
	}
	const read = queryDailyActivityKeyMetadata(db, rows).finally(() => {
		if (pendingKeyMetadata.get(rows)?.read === read) {
			pendingKeyMetadata.delete(rows);
		}
	});
	pendingKeyMetadata.set(rows, { db: db, read: read });
	return read;
}

/**
 * 读取密钥别名/名称元数据；别名解析失败只降级 metadata，不影响 Usage 页面。
 * @param db - 数据库连接
 * @param rows - 已聚合的 Usage 行
 */
async function queryDailyActivityKeyMetadata(db: DrizzleDb, rows: readonly DailyActivityRow[]): Promise<DailyActivityKeyMetadataMap> {
	const apiKeys = [...new Set(rows.map((row) => row.api_key).filter((apiKey) => apiKey.length > 0))];
	const metadataMap = new Map<string, DailyActivityKeyMetadata>();
	if (apiKeys.length === 0) {
		return metadataMap;
	}

	const repository = webUiSupportRepositoryFor(db);
	const activeRows = await repository.listActiveKeyMetadata(apiKeys);
	for (const row of activeRows) {
		metadataMap.set(row.token, makeDailyActivityKeyMetadata(row.keyAlias, row.keyName, row.teamId));
	}

	const missingApiKeys = apiKeys.filter((apiKey) => !metadataMap.has(apiKey));
	if (missingApiKeys.length === 0) {
		return metadataMap;
	}
	try {
		const deletedRows = await repository.listDeletedKeyMetadata(missingApiKeys);
		for (const row of deletedRows) {
			if (!metadataMap.has(row.token)) {
				metadataMap.set(row.token, makeDailyActivityKeyMetadata(row.keyAlias, row.keyName, row.teamId));
			}
		}
	} catch (error) {
		logger.warn("Daily Activity deleted key metadata 查询失败，使用 null metadata 降级", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return metadataMap;
}

/**
 * 本地时区路径：按调用方日历从原始日志聚合。
 * @param db - 数据库连接
 * @param config - 当前 Usage 路由的实体配置
 * @param req - HTTP 请求及认证主体
 * @param timezone - 已解析的浏览器时区
 * @param range - 本地日期范围与视图投影开关
 */
export async function loadLocalDailyActivityRows(
	db: DrizzleDb,
	config: DailyActivityRouteConfig,
	req: DailyActivityRequest,
	timezone: DailyActivityTimezone,
	range: {
		readonly startDay: string;
		readonly endDay: string;
		readonly includeEndpoint: boolean;
		readonly includeUpstreamAccount: boolean;
	},
): Promise<DailyActivityRow[]> {
	const filters = buildDailyActivityFilters(config, req, range.startDay, range.endDay, false);
	const rows = await webUiSupportRepositoryFor(db).listLocalDailyActivityRows(config.entityField, filters, {
		timezone: timezone,
		includeEndpoint: range.includeEndpoint,
		includeUpstreamAccount: range.includeUpstreamAccount,
	});
	return rows.map((row) => toDailyActivityRow(config, row));
}

/**
 * 原始日志已覆盖的最早本地日期；没有原始日志时返回 null。
 * @param db - 数据库连接
 * @param timezone - 已解析的请求时区
 */
export async function loadRawCoverageLocalDay(db: DrizzleDb, timezone: DailyActivityTimezone): Promise<string | null> {
	const first = await webUiSupportRepositoryFor(db).readRawCoverageFirstTimestamp();
	return first ? localDateForTimestamp(first, timezone) : null;
}

/**
 * 读取原始日志覆盖之前的历史日汇总行。
 * @param db - 数据库连接
 * @param config - 当前 Usage 路由的实体配置
 * @param req - HTTP 请求及认证主体
 * @param startDate - 起始日（含）
 * @param beforeDay - 只取该日之前的日汇总行
 * @param options - 分页参数
 */
export async function loadDailyActivityFallbackRows(
	db: DrizzleDb,
	config: DailyActivityRouteConfig,
	req: DailyActivityRequest,
	startDate: string,
	beforeDay: string,
	options: { readonly limit: number; readonly offset?: number },
): Promise<DailyActivityRow[]> {
	const filters = buildDailyActivityFilters(config, req, startDate, beforeDay, true);
	const rows = await webUiSupportRepositoryFor(db).listDailyActivityRows(config.entityField, filters, options);
	return rows as unknown as DailyActivityRow[];
}

/**
 * 统计原始日志覆盖之前的历史日汇总行数。
 * @param db - 数据库连接
 * @param config - 当前 Usage 路由的实体配置
 * @param req - HTTP 请求及认证主体
 * @param startDate - 起始日（含）
 * @param beforeDay - 只统计该日之前的日汇总行
 */
export async function countDailyActivityFallbackRows(
	db: DrizzleDb,
	config: DailyActivityRouteConfig,
	req: DailyActivityRequest,
	startDate: string,
	beforeDay: string,
): Promise<number> {
	const filters = buildDailyActivityFilters(config, req, startDate, beforeDay, true);
	return webUiSupportRepositoryFor(db).countDailyActivityRows(config.entityField, filters);
}

/**
 * `jsonb_agg` 返回的 key 指纹数组；驱动参数差异由字符串兜底，非法项直接丢弃。
 * @param value - 查询结果中的 upstream_key_hashes
 */
export function parseDailyActivityKeyHashes(value: unknown): readonly string[] {
	let parsed: unknown = value;
	if (typeof value === "string") {
		try {
			parsed = JSON.parse(value);
		} catch {
			return [];
		}
	}
	return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

/**
 * 把 PostgreSQL 的 numeric/bigint 字符串字段收敛为接口需要的数字。
 * @param config - 当前 Usage 路由的实体配置
 * @param value - 原始查询结果行
 */
export function toDailyActivityRow(config: DailyActivityRouteConfig, value: Record<string, unknown>): DailyActivityRow {
	const number = (item: unknown): number => Number(item ?? 0);
	return {
		date: String(value["date"]),
		api_key: String(value["api_key"] ?? ""),
		model: value["model"] === null ? null : String(value["model"] ?? ""),
		model_group: value["model_group"] === null ? null : String(value["model_group"] ?? ""),
		custom_llm_provider: value["custom_llm_provider"] === null ? null : String(value["custom_llm_provider"] ?? ""),
		mcp_namespaced_tool_name: value["mcp_namespaced_tool_name"] === null ? null : String(value["mcp_namespaced_tool_name"] ?? ""),
		endpoint: value["endpoint"] === null ? null : String(value["endpoint"] ?? ""),
		prompt_tokens: number(value["prompt_tokens"]),
		completion_tokens: number(value["completion_tokens"]),
		cache_read_input_tokens: number(value["cache_read_input_tokens"]),
		cache_creation_input_tokens: number(value["cache_creation_input_tokens"]),
		spend: number(value["spend"]),
		api_requests: number(value["api_requests"]),
		successful_requests: number(value["successful_requests"]),
		failed_requests: number(value["failed_requests"]),
		upstream_account_key: value["upstream_account_key"] === null ? null : String(value["upstream_account_key"] ?? ""),
		upstream_account_kind: value["upstream_account_kind"] === null ? null : String(value["upstream_account_kind"] ?? ""),
		upstream_account_id: value["upstream_account_id"] === null ? null : String(value["upstream_account_id"] ?? ""),
		upstream_key_hash: value["upstream_key_hash"] === null ? null : String(value["upstream_key_hash"] ?? ""),
		upstream_key_hashes: parseDailyActivityKeyHashes(value["upstream_key_hashes"]),
		[config.entityField]: value[config.entityField] ?? null,
	} as DailyActivityRow;
}

/**
 * 清空当前视图不需要的 endpoint，避免日汇总历史行把部分 endpoint 带进 summary/detail。
 * 原始日志路径已在 SQL 中投影 NULL，这里只处理日汇总表的行。
 * @param rows - 待裁剪的 Usage 行
 */
export function hideDailyActivityEndpoints(rows: readonly DailyActivityRow[]): DailyActivityRow[] {
	return rows.map((row) => ({ ...row, endpoint: null }));
}

/**
 * 解析 Usage 的按需加载视图；缺省仍返回原来的 full 响应，保证旧客户端和导出兼容。
 * @param query - Express 查询参数
 * @throws {ApiError} view 不是受支持的值时拒绝请求
 */
export function parseDailyActivityView(query: Record<string, unknown>): DailyActivityView {
	const value = query["view"];
	if (value === undefined || value === "full") {
		return "full";
	}
	if (typeof value !== "string" || ![...DAILY_ACTIVITY_DETAIL_VIEWS, "summary"].includes(value as DailyActivityView)) {
		throw ApiError.badRequest(
			"view must be one of full, summary, models, model_groups, providers, api_keys, mcp_servers, endpoints, entities, upstream_accounts",
		);
	}
	return value as DailyActivityView;
}

/**
 * 交叉拆分是否按 Usage 管理员的账号权限开放。
 *
 * 上游账号是跨 Key 的供应商身份，普通用户不能通过交叉图绕过账号视图的鉴权。
 * @param req - HTTP 请求
 */
export function allowsUpstreamAccountView(req: DailyActivityRequest): boolean {
	return req.auth !== undefined && isUsageAdmin(req.auth);
}

/**
 * 解析 `cross=1`：在某个维度的明细里，同时给出其它维度的每日拆分。
 *
 * 结果按当前视图排除自身维度——那正是明细列表本身；账号维度再按权限收紧。
 * @param view - 当前明细视图
 * @param query - Express 查询参数
 * @param allowAccounts - 是否允许返回账号维度
 * @throws {ApiError} 汇总视图（full/summary）上带 `cross` 时拒绝，那里每个实体都是独立的，没有“当前实体”
 */
export function parseDailyActivityCross(
	view: DailyActivityView,
	query: Record<string, unknown>,
	allowAccounts: boolean,
): DailyActivityCrossOptions {
	const value = query["cross"];
	if (value === undefined || value === "0" || value === "false") {
		return { requested: false, dimensions: [] };
	}
	if (view !== "full" && view !== "summary") {
		return {
			requested: true,
			dimensions: DAILY_ACTIVITY_CROSS_DIMENSIONS.filter(
				(dimension) => dimension !== view && (dimension !== "upstream_accounts" || allowAccounts),
			),
		};
	}
	throw ApiError.badRequest("cross is only supported on a dimension detail view");
}

/** Usage 账号维度展示所需的窄元数据；不包含任何密钥或完整 payload。 */
interface DailyActivityAccountMetadata extends Record<string, unknown> {
	readonly kind: "subscription" | "credential" | "unassociated" | "unattributed";
	readonly account_id: string;
	readonly label: string;
	readonly provider: string;
	readonly providers: readonly string[];
	readonly key_count: number;
	readonly sample_key_hash: string | null;
	readonly trashed: boolean;
	readonly deleted: boolean;
}

/**
 * 拆分账号分组的稳定键。
 * @param key - `subscription:<id>` / `credential:<name>` / `key:<hash>` / `unattributed`
 */
export function parseUpstreamAccountKey(key: string): {
	readonly kind: "subscription" | "credential" | "key" | "unattributed";
	readonly id: string;
} {
	if (key.startsWith("subscription:")) {
		return { kind: "subscription", id: key.slice("subscription:".length) };
	}
	if (key.startsWith("credential:")) {
		return { kind: "credential", id: key.slice("credential:".length) };
	}
	if (key.startsWith("key:")) {
		return { kind: "key", id: key.slice("key:".length) };
	}
	return { kind: "unattributed", id: "" };
}

/**
 * 用当前账号表与 Credential 表补全展示 label。
 *
 * 账号身份读取与日志详情共用 `loadUpstreamAccountIdentities`：两个页面必须用同一套
 * label 规则，否则同一个订阅账号会在 Usage 与详情抽屉里显示成不同名字。这里只负责
 * 把分组内观测到的 provider 集合与 key 指纹拼回 Usage 的行形状。
 * @param db - 数据库连接
 * @param grouped - 按账号键聚合的 key 指纹与 provider
 */
export async function loadDailyActivityAccountMetadata(
	db: DrizzleDb,
	grouped: ReadonlyMap<string, { readonly keyHashes: ReadonlySet<string>; readonly providers: ReadonlySet<string> }>,
): Promise<ReadonlyMap<string, DailyActivityAccountMetadata>> {
	const entries = [...grouped.entries()];
	const lookup = await loadUpstreamAccountIdentities(
		db,
		entries.flatMap(([key, item]) => {
			const parsed = parseUpstreamAccountKey(key);
			if (parsed.kind !== "subscription" && parsed.kind !== "credential") {
				return [];
			}
			const providers = [...item.providers].filter((provider) => provider.length > 0).sort();
			return [{ kind: parsed.kind, id: parsed.id, providerFallback: providers[0] ?? "" }];
		}),
	);

	const result = new Map<string, DailyActivityAccountMetadata>();
	for (const [key, item] of entries) {
		const parsed = parseUpstreamAccountKey(key);
		const providers = [...item.providers].filter((provider) => provider.length > 0).sort();
		const keyHashes = [...item.keyHashes].sort();
		const sampleKeyHash = keyHashes[0] ?? null;
		let kind: DailyActivityAccountMetadata["kind"] = "unattributed";
		let accountId = "";
		let label = "Not recorded";
		let provider = providers[0] ?? "";
		let trashed = false;
		let deleted = false;
		if (parsed.kind === "subscription" || parsed.kind === "credential") {
			const identity = lookup.identities.get(upstreamAccountIdentityKey(parsed.kind, parsed.id));
			if (identity !== undefined) {
				kind = identity.kind;
				accountId = identity.id;
				label = identity.label;
				provider = identity.provider;
				trashed = identity.trashed;
				deleted = identity.deleted;
			}
		} else if (parsed.kind === "key") {
			kind = "unassociated";
			accountId = parsed.id;
			label = `Unassociated key ${parsed.id.slice(0, 8)}`;
		}
		result.set(key, {
			kind: kind,
			account_id: accountId,
			label: label,
			provider: providers.length > 1 ? "multiple" : provider,
			providers: providers,
			key_count: keyHashes.length,
			sample_key_hash: sampleKeyHash,
			trashed: trashed,
			deleted: deleted,
		});
	}
	return result;
}

/**
 * 原始 Usage 行的缓存键。
 *
 * 缓存的是未按视图裁剪的原始行，因此必须把鉴权范围、时区和所有过滤条件都纳入键；
 * 只放行日期范围会导致不同 Key/用户之间串数据。
 * @param config - 当前 Usage 路由的实体配置
 * @param req - HTTP 请求及认证主体
 * @param timezone - 已解析的浏览器时区
 * @param options - 原始日志覆盖范围与本视图投影开关；早于覆盖范围的请求共用同一份缓存
 */
export function dailyActivityRowsCacheKey(
	config: DailyActivityRouteConfig,
	req: DailyActivityRequest,
	timezone: DailyActivityTimezone,
	options: DailyActivityLocalQueryOptions,
): string {
	const auth = req.auth;
	const single = config.singleFilterParam ? req.query[config.singleFilterParam] : undefined;
	const search = req.query["api_key_search"] ?? req.query["key_alias"] ?? req.query["q"];
	return JSON.stringify([
		config.entityField,
		config.filterParam,
		config.singleFilterParam ?? "",
		config.excludeFilterParam ?? "",
		options.startDay,
		options.endDay,
		options.includeEndpoint,
		options.includeUpstreamAccount,
		timezone.name ?? "",
		timezone.offsetMinutes ?? null,
		auth?.user_role ?? "",
		auth?.user_id ?? "",
		auth?.team_id ?? "",
		auth?.organization_id ?? "",
		auth?.token ?? "",
		parseDailyActivityList(req.query[config.filterParam]).slice().sort(),
		typeof single === "string" ? single : "",
		config.excludeFilterParam ? parseDailyActivityList(req.query[config.excludeFilterParam]).slice().sort() : [],
		typeof req.query["model"] === "string" ? req.query["model"] : "",
		parseDailyActivityList(req.query["api_key"]).slice().sort(),
		typeof search === "string" ? search : "",
	]);
}
