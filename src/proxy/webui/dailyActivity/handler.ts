/**
 * Usage 日报的响应组装与路由处理
 *
 * 这一层决定一次请求走哪条数据路径（带时区的原始日志、日汇总历史、还是两者合并），
 * 再把查询层读到的行交给聚合层组装成 full/summary/detail 三种响应。它同时握住
 * 行缓存与两条路线的拼接规则，因此是唯一知道「哪些日期来自原始日志」的地方。
 *
 * 它与查询、聚合分开：这里改的是请求编排与响应选择，改动频率和动机都不同于 SQL 装载
 * 和统计口径，拆开后读代码的人可以按「这次要改哪一类问题」直接进对应文件。
 */

import { webUiSupportRepositoryFor } from "../../../repositories/WebUiSupportRepository";
import { HTTP_FORBIDDEN } from "../roles";
import { ApiError, HTTP_STATUS } from "../../../core/api/ApiError";
import type { DrizzleDb } from "../../../core/db/Database";
import { isUsageAdmin, usageDateRange } from "../../../spend/UsageQuery";
import { nextCalendarDay, parseDailyActivityTimezone } from "../../../spend/DailyActivityTimezone";
import type { UsageActivityCache } from "../../UsageActivityCache";
import {
	DAILY_ACTIVITY_SUMMARY_VIEWS,
	addDailyActivityMetrics,
	aggregateDailyActivityDays,
	aggregateDailyActivityDimensionTotals,
	aggregateDailyActivityRows,
	compareDailyActivityItems,
	dailyActivityDimensionValue,
	getDailyActivityKeyMetadata,
	limitDailyActivityCrossSeries,
	makeDailyActivityMetrics,
	type DailyActivityCrossBreakdown,
	type DailyActivityCrossDimension,
	type DailyActivityCrossOptions,
	type DailyActivityDetailItem,
	type DailyActivityDetailResponse,
	type DailyActivityDetailView,
	type DailyActivityKeyMetadataMap,
	type DailyActivityMetadata,
	type DailyActivityMetrics,
	type DailyActivityResponse,
	type DailyActivityResponsePayload,
	type DailyActivityRequest,
	type DailyActivityRouteConfig,
	type DailyActivityRow,
	type DailyActivitySummaryResponse,
	type MutableDailyActivityCrossItem,
	type MutableDailyActivityDetailItem,
} from "./aggregation";
import {
	allowsUpstreamAccountView,
	buildDailyActivityFilters,
	countDailyActivityFallbackRows,
	dailyActivityRowsCacheKey,
	hideDailyActivityEndpoints,
	loadDailyActivityAccountMetadata,
	loadDailyActivityFallbackRows,
	loadDailyActivityKeyMetadata,
	loadLocalDailyActivityRows,
	loadRawCoverageLocalDay,
	parseDailyActivityCross,
	parseDailyActivityPage,
	parseDailyActivityView,
	sortDailyActivityRows,
} from "./query";

const DAILY_ACTIVITY_DEFAULT_PAGE = 1;
const DAILY_ACTIVITY_TOTAL_PAGES_EMPTY = 1;
/** 聚合响应最多保留的日期/主体结果数，防止标签等维度生成无界页面。 */
const DAILY_ACTIVITY_MAX_AGGREGATED_RESULTS = 10_000;
/** 聚合查询允许读取的源明细行数；一年日汇总约 3 万行，原 1 万上限会误伤 YTD。 */
const DAILY_ACTIVITY_MAX_SOURCE_ROWS = 100_000;
/**
 * 组装兼容的 full 响应；聚合结果过多时拒绝请求。
 * @param db - 数据库句柄
 * @param config - 当前路由的实体维度配置
 * @param rows - 已按权限过滤的 Usage 行
 * @param options - 分页参数与是否已聚合
 */
export async function buildDailyActivityResponse(
	db: DrizzleDb,
	config: DailyActivityRouteConfig,
	rows: readonly DailyActivityRow[],
	options: { readonly aggregated: boolean; readonly page: number; readonly pageSize: number; readonly totalCount: number },
): Promise<DailyActivityResponse> {
	const keyMetadataMap = await loadDailyActivityKeyMetadata(db, rows);
	const results = aggregateDailyActivityRows(rows, config.entityField, keyMetadataMap);
	if (options.aggregated && results.length > DAILY_ACTIVITY_MAX_AGGREGATED_RESULTS) {
		throw ApiError.badRequest("Too many aggregated usage rows; narrow the date range or entity filters");
	}
	const totals = makeDailyActivityMetrics();
	for (const row of rows) {
		addDailyActivityMetrics(totals, row);
	}
	const totalPages = options.aggregated
		? DAILY_ACTIVITY_TOTAL_PAGES_EMPTY
		: Math.max(DAILY_ACTIVITY_TOTAL_PAGES_EMPTY, Math.ceil(options.totalCount / options.pageSize));
	return {
		results: results,
		metadata: {
			total_spend: totals.spend,
			total_prompt_tokens: totals.prompt_tokens,
			total_completion_tokens: totals.completion_tokens,
			total_tokens: totals.total_tokens,
			total_api_requests: totals.api_requests,
			total_successful_requests: totals.successful_requests,
			total_failed_requests: totals.failed_requests,
			total_cache_read_input_tokens: totals.cache_read_input_tokens,
			total_cache_creation_input_tokens: totals.cache_creation_input_tokens,
			total_pages: totalPages,
			has_more: options.aggregated ? false : options.page * options.pageSize < options.totalCount,
			page: options.page,
		},
	};
}

/**
 * 生成公共 metadata；detail 的 total_count 由调用方补充。
 * @param rows - 用于汇总的明细
 * @param page - 当前页
 * @param pageSize - 每页条数
 * @param totalCount - 不分页前的总条数
 * @param totalPages - 总页数；聚合响应固定 1
 */
export function makeDailyActivityMetadata(
	rows: readonly DailyActivityRow[],
	page: number,
	pageSize: number,
	totalCount: number,
	totalPages = 1,
): DailyActivityMetadata {
	const totals = makeDailyActivityMetrics();
	for (const row of rows) {
		addDailyActivityMetrics(totals, row);
	}
	return {
		total_spend: totals.spend,
		total_prompt_tokens: totals.prompt_tokens,
		total_completion_tokens: totals.completion_tokens,
		total_tokens: totals.total_tokens,
		total_api_requests: totals.api_requests,
		total_successful_requests: totals.successful_requests,
		total_failed_requests: totals.failed_requests,
		total_cache_read_input_tokens: totals.cache_read_input_tokens,
		total_cache_creation_input_tokens: totals.cache_creation_input_tokens,
		total_pages: totalPages,
		has_more: page * pageSize < totalCount,
		page: page,
	};
}

/**
 * 生成 summary 响应：日指标 + 各维度总量，不含逐日嵌套明细。
 * @param db - 数据库连接
 * @param config - 当前 Usage 路由配置
 * @param rows - 已合并原始日志与历史日汇总的行
 */
export async function buildDailyActivitySummary(
	db: DrizzleDb,
	config: DailyActivityRouteConfig,
	rows: readonly DailyActivityRow[],
): Promise<DailyActivitySummaryResponse> {
	const keyMetadataMap = await loadDailyActivityKeyMetadata(db, rows);
	const dimensions = Object.fromEntries(
		[...DAILY_ACTIVITY_SUMMARY_VIEWS].map((dimension) => [
			dimension,
			aggregateDailyActivityDimensionTotals(rows, dimension, config.entityField, keyMetadataMap),
		]),
	) as DailyActivitySummaryResponse["dimensions"];
	return {
		view: "summary",
		results: aggregateDailyActivityDays(rows),
		dimensions: dimensions,
		metadata: makeDailyActivityMetadata(rows, 1, rows.length, rows.length),
	};
}

/**
 * 生成某个实体在其它维度上的每日分组，供展开区的交叉堆叠图使用。
 *
 * 输入是已经按当前实体过滤过的行，所以这些分组与明细卡片上的总量同源：任何一天的
 * 各段之和都等于当天这一实体的用量。每个维度按花费取前若干名，余量并成一条 Other
 * （见 `DAILY_ACTIVITY_CROSS_MAX_SERIES`），避免一个模型被上百个 Key 调用时把图撑爆。
 * @param db - 数据库连接
 * @param config - 当前 Usage 路由配置
 * @param rows - 已按当前实体过滤的 Usage 行
 * @param dimensions - 要拆分的维度（已排除当前视图与无权限的账号维度）
 * @param keyMetadataMap - 已按同一批行加载的 Key 元数据
 */
export async function buildDailyActivityCross(
	db: DrizzleDb,
	config: DailyActivityRouteConfig,
	rows: readonly DailyActivityRow[],
	dimensions: readonly DailyActivityCrossDimension[],
	keyMetadataMap: DailyActivityKeyMetadataMap,
): Promise<DailyActivityCrossBreakdown | undefined> {
	if (dimensions.length === 0) {
		return undefined;
	}
	const grouped = new Map<DailyActivityCrossDimension, Map<string, MutableDailyActivityCrossItem>>();
	for (const dimension of dimensions) {
		grouped.set(dimension, new Map<string, MutableDailyActivityCrossItem>());
	}
	for (const row of rows) {
		for (const [dimension, bucket] of grouped) {
			const key = dailyActivityDimensionValue(row, dimension, config.entityField);
			if (!key) {
				continue;
			}
			const item = bucket.get(key) ?? {
				metrics: makeDailyActivityMetrics(),
				daily: new Map<string, DailyActivityMetrics>(),
				keyHashes: new Set<string>(),
				providers: new Set<string>(),
			};
			if (dimension === "upstream_accounts") {
				for (const hash of row.upstream_key_hashes ?? []) {
					item.keyHashes.add(hash);
				}
				if (row.upstream_key_hash) {
					item.keyHashes.add(row.upstream_key_hash);
				}
				if (row.custom_llm_provider) {
					item.providers.add(row.custom_llm_provider);
				}
			}
			addDailyActivityMetrics(item.metrics, row);
			const day = item.daily.get(row.date) ?? makeDailyActivityMetrics();
			addDailyActivityMetrics(day, row);
			item.daily.set(row.date, day);
			bucket.set(key, item);
		}
	}

	const accountGroups = grouped.get("upstream_accounts");
	const accountMetadata = accountGroups ? await loadDailyActivityAccountMetadata(db, accountGroups) : undefined;
	const cross: DailyActivityCrossBreakdown = {};
	for (const [dimension, bucket] of grouped) {
		const items = [...bucket.entries()]
			.map(([key, item]) => {
				const result: DailyActivityDetailItem = {
					key: key,
					metrics: item.metrics,
					metadata:
						dimension === "api_keys"
							? getDailyActivityKeyMetadata(keyMetadataMap, key)
							: dimension === "upstream_accounts"
								? accountMetadata?.get(key)
								: undefined,
					daily: [...item.daily.entries()]
						.map(([date, metrics]) => ({ date: date, metrics: metrics }))
						.sort((left, right) => left.date.localeCompare(right.date)),
				};
				return result;
			})
			.sort(compareDailyActivityItems);
		cross[dimension] = limitDailyActivityCrossSeries(dimension, items);
	}
	return cross;
}

/**
 * 生成某一维度的分页明细；每个实体只带自身日序列和 Top 关联项，避免全维度复制。
 * @param db - 数据库连接
 * @param config - 当前 Usage 路由配置
 * @param rows - 已合并原始日志与历史日汇总的行
 * @param view - 目标维度
 * @param req - HTTP 请求，提供 entity/page/page_size
 * @param cross - 交叉拆分开关与维度（`cross=1` 时由 handler 解析）
 */
export async function buildDailyActivityDetail(
	db: DrizzleDb,
	config: DailyActivityRouteConfig,
	rows: readonly DailyActivityRow[],
	view: DailyActivityDetailView,
	req: DailyActivityRequest,
	cross: DailyActivityCrossOptions,
): Promise<DailyActivityDetailResponse> {
	const entity = typeof req.query["entity"] === "string" ? req.query["entity"] : null;
	if (cross.requested && (!entity || entity.length === 0)) {
		throw ApiError.badRequest("cross requires entity");
	}
	const filteredRows = entity ? rows.filter((row) => dailyActivityDimensionValue(row, view, config.entityField) === entity) : rows;
	const keyMetadataMap = await loadDailyActivityKeyMetadata(db, filteredRows);
	const crossBreakdown = cross.requested
		? await buildDailyActivityCross(db, config, filteredRows, cross.dimensions, keyMetadataMap)
		: undefined;
	const grouped = new Map<string, MutableDailyActivityDetailItem>();
	for (const row of filteredRows) {
		const key = dailyActivityDimensionValue(row, view, config.entityField);
		if (!key) {
			continue;
		}
		const item = grouped.get(key) ?? {
			metrics: makeDailyActivityMetrics(),
			daily: new Map<string, DailyActivityMetrics>(),
			topApiKeys: new Map<string, DailyActivityMetrics>(),
			topModels: new Map<string, DailyActivityMetrics>(),
			keyHashes: new Set<string>(),
			providers: new Set<string>(),
		};
		if (view === "upstream_accounts") {
			for (const hash of row.upstream_key_hashes ?? []) {
				item.keyHashes.add(hash);
			}
			if (row.upstream_key_hash) {
				item.keyHashes.add(row.upstream_key_hash);
			}
			if (row.custom_llm_provider) {
				item.providers.add(row.custom_llm_provider);
			}
		}
		addDailyActivityMetrics(item.metrics, row);
		const day = item.daily.get(row.date) ?? makeDailyActivityMetrics();
		addDailyActivityMetrics(day, row);
		item.daily.set(row.date, day);
		if (view !== "api_keys" && row.api_key) {
			const nested = item.topApiKeys.get(row.api_key) ?? makeDailyActivityMetrics();
			addDailyActivityMetrics(nested, row);
			item.topApiKeys.set(row.api_key, nested);
		}
		if ((view === "api_keys" || view === "upstream_accounts") && row.model) {
			const nested = item.topModels.get(row.model) ?? makeDailyActivityMetrics();
			addDailyActivityMetrics(nested, row);
			item.topModels.set(row.model, nested);
		}
		grouped.set(key, item);
	}
	const accountMetadata = view === "upstream_accounts" ? await loadDailyActivityAccountMetadata(db, grouped) : undefined;

	const items = [...grouped.entries()]
		.map(([key, item]) => {
			const result: DailyActivityDetailItem = {
				key: key,
				metrics: item.metrics,
				metadata: view === "api_keys" ? getDailyActivityKeyMetadata(keyMetadataMap, key) : accountMetadata?.get(key),
				daily: [...item.daily.entries()]
					.map(([date, metrics]) => ({ date: date, metrics: metrics }))
					.sort((left, right) => left.date.localeCompare(right.date)),
				top_api_keys: [...item.topApiKeys.entries()]
					.map(([nestedKey, metrics]) => ({
						key: nestedKey,
						metrics: metrics,
						metadata: getDailyActivityKeyMetadata(keyMetadataMap, nestedKey),
					}))
					.sort(compareDailyActivityItems)
					.slice(0, 10),
				top_models: [...item.topModels.entries()]
					.map(([nestedKey, metrics]) => ({ key: nestedKey, metrics: metrics }))
					.sort(compareDailyActivityItems)
					.slice(0, 10),
			};
			return result;
		})
		.sort(compareDailyActivityItems);

	const pageSize = Math.min(100, parseDailyActivityPage(req.query["page_size"], 20));
	const page = parseDailyActivityPage(req.query["page"], 1);
	const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
	const pageItems = items.slice((page - 1) * pageSize, page * pageSize);
	const metadata = makeDailyActivityMetadata(filteredRows, page, pageSize, items.length, totalPages);
	return {
		view: view,
		results: aggregateDailyActivityDays(filteredRows),
		items: pageItems,
		metadata: { ...metadata, total_count: items.length },
		...(crossBreakdown ? { cross: crossBreakdown } : {}),
	};
}
/**
 * 生成 Usage 路由处理函数；按有无时区选择原始日志或日汇总路径。
 * @param db - 数据库句柄
 * @param config - 当前路由的实体维度配置
 * @param aggregated - 是否只读日汇总历史
 * @param rowsCache - 原始日志行缓存
 */
export function buildDailyActivityHandler(
	db: DrizzleDb,
	config: DailyActivityRouteConfig,
	aggregated: boolean,
	rowsCache: UsageActivityCache<readonly DailyActivityRow[]>,
) {
	return async (req: DailyActivityRequest): Promise<DailyActivityResponsePayload> => {
		const startDate = typeof req.query["start_date"] === "string" ? req.query["start_date"] : null;
		const endDate = typeof req.query["end_date"] === "string" ? req.query["end_date"] : null;
		if (!startDate || !endDate) {
			throw ApiError.httpException(HTTP_STATUS.BAD_REQUEST, { error: "Please provide start_date and end_date" });
		}

		const range = usageDateRange(req.query);
		const timezone = parseDailyActivityTimezone(req.query);
		const view = parseDailyActivityView(req.query);
		if (view !== "full" && !aggregated) {
			throw ApiError.badRequest("view is only supported on the aggregated Usage endpoint");
		}
		if (view === "upstream_accounts" && (!req.auth || !isUsageAdmin(req.auth))) {
			// 上游账号是跨 Key 的供应商身份，不能暴露给普通 Key 的使用者。
			throw new ApiError(HTTP_FORBIDDEN, "Upstream account view requires admin access");
		}
		if (view === "upstream_accounts" && !timezone) {
			// 历史日汇总表没有 key 事实，无法回填账号；拒绝比返回一半错误数据更安全。
			throw ApiError.badRequest("Upstream account view requires a timezone");
		}
		const page = aggregated ? DAILY_ACTIVITY_DEFAULT_PAGE : parseDailyActivityPage(req.query["page"], DAILY_ACTIVITY_DEFAULT_PAGE);
		const pageSize = Math.min(1000, parseDailyActivityPage(req.query["page_size"], 50));
		// 交叉拆分要在同一批行上给出其它维度，endpoint 与账号投影只为它开启。
		const cross = parseDailyActivityCross(view, req.query, allowsUpstreamAccountView(req));
		const crossNeedsEndpoint = cross.dimensions.includes("endpoints");
		const crossNeedsAccount = cross.dimensions.includes("upstream_accounts");
		// endpoint 已由 0019 迁移投影为小列；仍只在 Endpoint 页、完整导出与交叉拆分时返回该维度，
		// summary/其它明细页保持 NULL，既维持现有 API 契约也减少返回宽度。
		const includeEndpoint = !aggregated || view === "endpoints" || view === "full" || crossNeedsEndpoint;
		const includeUpstreamAccount = aggregated && (view === "upstream_accounts" || crossNeedsAccount);

		if (timezone) {
			// 原始日志从 TS 服务开始写入时才有数据；早于它覆盖范围的历史交给日汇总表。
			// 缓存按实际原始查询范围命中：7 天、30 天和 YTD 都以同一份近期原始行开始，
			// 切换时间范围时不需要重新扫描 SpendLogs。
			const firstRawDay = await loadRawCoverageLocalDay(db, timezone);
			const rawStartDay = firstRawDay && range.startDay <= firstRawDay ? firstRawDay : range.startDay;
			const hasRawRange = firstRawDay === null || rawStartDay <= range.endDay;
			const rawRows = hasRawRange
				? await rowsCache.get(
						dailyActivityRowsCacheKey(config, req, timezone, {
							startDay: rawStartDay,
							endDay: range.endDay,
							includeEndpoint: includeEndpoint,
							includeUpstreamAccount: includeUpstreamAccount,
						}),
						() =>
							loadLocalDailyActivityRows(db, config, req, timezone, {
								startDay: rawStartDay,
								endDay: range.endDay,
								includeEndpoint: includeEndpoint,
								includeUpstreamAccount: includeUpstreamAccount,
							}),
					)
				: [];
			const rows = rawStartDay === range.startDay ? rawRows : rawRows.filter((row) => row.date >= range.startDay);
			// 原始日志表完全为空、或请求整段早于原始覆盖时，全部走日汇总历史。
			const fallbackBefore =
				firstRawDay === null || firstRawDay > range.endDay
					? nextCalendarDay(range.endDay)
					: range.startDay < rawStartDay
						? rawStartDay
						: null;
			if (aggregated) {
				const fallbackRows = fallbackBefore
					? await loadDailyActivityFallbackRows(db, config, req, range.startDay, fallbackBefore, {
							limit: DAILY_ACTIVITY_MAX_SOURCE_ROWS + 1,
						})
					: [];
				const combined = sortDailyActivityRows([
					...rows,
					...(includeEndpoint ? fallbackRows : hideDailyActivityEndpoints(fallbackRows)),
				]);
				if (combined.length > DAILY_ACTIVITY_MAX_SOURCE_ROWS) {
					throw ApiError.badRequest("Too many usage rows; narrow the date range or entity filters");
				}
				if (view === "summary") {
					return buildDailyActivitySummary(db, config, combined);
				}
				if (view !== "full") {
					return buildDailyActivityDetail(db, config, combined, view, req, cross);
				}
				return buildDailyActivityResponse(db, config, combined, {
					aggregated: true,
					page: page,
					pageSize: pageSize,
					totalCount: combined.length,
				});
			}
			const fallbackCount = fallbackBefore
				? await countDailyActivityFallbackRows(db, config, req, range.startDay, fallbackBefore)
				: 0;
			const totalCount = rows.length + fallbackCount;
			const offset = (page - 1) * pageSize;
			const pageRows = rows.slice(offset, offset + pageSize);
			if (pageRows.length < pageSize && fallbackBefore) {
				const fallbackOffset = Math.max(0, offset - rows.length);
				pageRows.push(
					...(await loadDailyActivityFallbackRows(db, config, req, range.startDay, fallbackBefore, {
						limit: pageSize - pageRows.length,
						offset: fallbackOffset,
					})),
				);
			}
			return buildDailyActivityResponse(db, config, pageRows, {
				aggregated: false,
				page: page,
				pageSize: pageSize,
				totalCount: totalCount,
			});
		}

		const filters = buildDailyActivityFilters(config, req, startDate, endDate, false);
		const repository = webUiSupportRepositoryFor(db);
		const totalCount = await repository.countDailyActivityRows(config.entityField, filters);
		const selectedRows = (await repository.listDailyActivityRows(
			config.entityField,
			filters,
			aggregated ? { limit: DAILY_ACTIVITY_MAX_SOURCE_ROWS + 1 } : { limit: pageSize, offset: (page - 1) * pageSize },
		)) as unknown as DailyActivityRow[];
		const rows = includeEndpoint ? selectedRows : hideDailyActivityEndpoints(selectedRows);
		if (aggregated && rows.length > DAILY_ACTIVITY_MAX_SOURCE_ROWS) {
			throw ApiError.badRequest("Too many usage rows; narrow the date range or entity filters");
		}
		if (view === "summary") {
			return buildDailyActivitySummary(db, config, rows as unknown as DailyActivityRow[]);
		}
		if (view !== "full") {
			return buildDailyActivityDetail(db, config, rows as unknown as DailyActivityRow[], view, req, cross);
		}
		return buildDailyActivityResponse(db, config, rows as unknown as DailyActivityRow[], {
			aggregated: aggregated,
			page: page,
			pageSize: pageSize,
			totalCount: totalCount,
		});
	};
}
