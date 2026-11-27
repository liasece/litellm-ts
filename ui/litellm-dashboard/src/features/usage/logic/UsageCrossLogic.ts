import type { UsageCrossBreakdown, UsageCrossDimension, UsageDetailView, UsageTeam } from "../support/UsageModels";
import { activitySeriesFromItems, type ActivitySeries } from "./UsageSeriesLogic";

/** 展开区里能展开的实体种类；Endpoint 分区没有“当前实体”，所以不在这里。 */
export type UsageCrossEntityKind = "model" | "key" | "account" | "agent";

/** 实体种类 → 明细视图；交叉拆分要带上同一个视图，后端才能按这个实体过滤出行。 */
const CROSS_VIEW: Readonly<Record<UsageCrossEntityKind, UsageDetailView>> = {
	model: "models",
	key: "api_keys",
	account: "upstream_accounts",
	agent: "entities",
};

/**
 * 每种实体在展开区里要补哪几个其它维度。
 *
 * 当前维度不在其中：那正是折叠列表本身，同一份数据再画一遍没有新信息。
 * 账号维度排在最后，普通用户拿不到时少画两张图而不是留一个空位。
 */
const CROSS_DIMENSIONS: Readonly<Record<UsageCrossEntityKind, readonly UsageCrossDimension[]>> = {
	model: ["api_keys", "endpoints", "upstream_accounts"],
	key: ["models", "endpoints", "upstream_accounts"],
	account: ["models", "api_keys", "endpoints"],
	agent: ["models", "api_keys", "endpoints"],
};

/** 交叉拆分用的明细视图。 */
export function crossDetailView(kind: UsageCrossEntityKind): UsageDetailView {
	return CROSS_VIEW[kind];
}

/**
 * 该实体实际要展示的交叉维度。
 *
 * 上游账号是跨 Key 的供应商身份，只对 Usage 管理员开放；后端对普通用户直接不返回
 * 这个维度，请求里留着只会多一次往返，所以这里提前去掉。
 * @param kind - 当前展开的实体种类
 * @param allowAccounts - 当前用户是否可看上游账号维度
 */
export function crossDimensions(kind: UsageCrossEntityKind, allowAccounts: boolean): UsageCrossDimension[] {
	return CROSS_DIMENSIONS[kind].filter((dimension) => dimension !== "upstream_accounts" || allowAccounts);
}

/** 交叉维度在图表标题里用的名词，与 `UsageSeriesCard` 的 `entityKind` 取值一致。 */
export function crossDimensionKind(dimension: UsageCrossDimension): "model" | "key" | "endpoint" | "account" {
	return dimension === "api_keys"
		? "key"
		: dimension === "endpoints"
			? "endpoint"
			: dimension === "upstream_accounts"
				? "account"
				: "model";
}

/**
 * 把一个交叉维度转成堆叠图。
 *
 * 交叉拆分里每个维度都是同一实体（当前展开项）的分组，日序列由后端按这批行算好，
 * 所以这里不再补日期：卡片会用页面给的全范围把没有请求的日子补成 No data。
 * @param breakdown - 后端返回的交叉拆分；为空时得到空图
 * @param dimension - 要画的维度
 * @param teams - 团队别名，用于 Key 展示
 */
export function crossActivitySeries(
	breakdown: UsageCrossBreakdown | null | undefined,
	dimension: UsageCrossDimension,
	teams: UsageTeam[],
): ActivitySeries {
	const items = breakdown?.[dimension] ?? [];
	return activitySeriesFromItems(items, [], teams, dimension === "api_keys", dimension === "upstream_accounts");
}

/** 该维度是否有可画的分组；用来决定整块交叉区是出图还是留一句“没有其它维度的用量”。 */
export function hasCrossData(breakdown: UsageCrossBreakdown | null | undefined, dimensions: readonly UsageCrossDimension[]): boolean {
	return dimensions.some((dimension) => (breakdown?.[dimension]?.length ?? 0) > 0);
}
