/**
 * 上游模型信息的类型与格式化。
 *
 * 后端 `/model/upstream_info` 与 `/v2/model/info` 里的 `upstream_model_info` 是同一份
 * 结构：上游给出的 model_info 语义字段 + 抓取时间 + 哪些字段真的被代理采用了。界面
 * 不猜字段含义，只按这里声明的映射展示。
 */

/** 后端返回的上游信息块。 */
export interface UpstreamModelInfoPayload {
	readonly source: string;
	readonly upstream_model: string;
	readonly display_name?: string;
	readonly status: "ok" | "unsupported" | "error";
	readonly stale: boolean;
	readonly fetched_at: string;
	readonly expires_at: string;
	readonly error?: string;
	readonly model_info: Record<string, unknown> | null;
	readonly raw: Record<string, unknown> | null;
	/** 上游声明的峰时倍价规则；上游不提峰谷时缺省。 */
	readonly peak_pricing?: {
		readonly multiplier: number;
		readonly timezone?: string;
		readonly windows: ReadonlyArray<{ readonly days: readonly number[]; readonly start: string; readonly end: string }>;
	};
	/** 上游声明的档位月度额度（美元）：这是模型级上限，不是账号级额度。 */
	readonly monthly_usage?: Readonly<Record<string, number>>;
	readonly filled_fields: readonly string[];
}

/** `/model/upstream_info` 的单条部署条目。 */
export interface UpstreamModelInfoEntry {
	readonly model_name: string;
	readonly model_id: string;
	readonly provider: string | null;
	readonly upstream_model_info: UpstreamModelInfoPayload | null;
}

/** 展示顺序与中文标签；也决定气泡里出现哪些行。 */
export const UPSTREAM_FIELD_LABELS: ReadonlyArray<readonly [string, string]> = [
	["max_input_tokens", "上下文窗口"],
	["max_output_tokens", "最大输出"],
	["input_cost_per_token", "输入单价"],
	["output_cost_per_token", "输出单价"],
	["cache_read_input_token_cost", "缓存读取单价"],
	["cache_creation_input_token_cost", "缓存写入单价"],
	["supports_vision", "图片输入"],
	["supports_function_calling", "工具调用"],
	["supports_reasoning", "推理"],
	["supports_response_schema", "结构化输出"],
];

/**
 * token 数量转成易读形式：1M / 131K / 8192。
 * @param value - token 数
 */
export function formatTokenCount(value: unknown): string {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return "—";
	}
	if (value >= 1_000_000) {
		const millions = value / 1_000_000;
		return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
	}
	if (value >= 1_000) {
		const thousands = value / 1_000;
		return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}K`;
	}
	return String(value);
}

/**
 * per-token 单价转成「每百万 token」的美元展示。
 * @param value - per-token 价格
 */
export function formatCostPerMillion(value: unknown): string {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return "—";
	}
	const perMillion = value * 1_000_000;
	const digits = perMillion >= 1 ? 2 : perMillion >= 0.01 ? 3 : 4;
	return `$${perMillion.toFixed(digits)}`;
}

/**
 * 单字段展示值：成本字段换算成每百万，布尔显示 支持/不支持，数字按 token 格式化。
 * @param field - model_info 字段名
 * @param value - 字段值
 */
export function formatUpstreamField(field: string, value: unknown): string {
	if (typeof value === "boolean") {
		return value ? "支持" : "不支持";
	}
	if (field.includes("cost") || field.includes("price")) {
		return formatCostPerMillion(value);
	}
	return formatTokenCount(value);
}

/** 气泡里的一行。 */
export interface UpstreamFieldRow {
	readonly field: string;
	readonly label: string;
	readonly value: string;
}

/** 档位名的展示顺序与中文标签；未列出的档位排在后面按名字排序。 */
const PLAN_LABELS: ReadonlyArray<readonly [string, string]> = [
	["go", "Go"],
	["go-plus", "Go Plus"],
	["go-teams", "Go Teams"],
];

/** ISO 星期号 → 中文。 */
const WEEKDAY_LABELS: Readonly<Record<number, string>> = {
	1: "周一",
	2: "周二",
	3: "周三",
	4: "周四",
	5: "周五",
	6: "周六",
	7: "周日",
};

/**
 * 档位月度额度：`{go:100, "go-plus":200}` → `$100（Go）· $200（Go Plus）`。
 * @param value - 上游 `go.monthly_usage`
 */
export function formatMonthlyUsage(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const entries = Object.entries(value as Record<string, unknown>).filter(
		(entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] > 0,
	);
	if (entries.length === 0) {
		return undefined;
	}
	const rank = (plan: string): number => {
		const index = PLAN_LABELS.findIndex(([key]) => key === plan);
		return index === -1 ? PLAN_LABELS.length : index;
	};
	entries.sort((left, right) => rank(left[0]) - rank(right[0]) || left[0].localeCompare(right[0]));
	return entries.map(([plan, amount]) => `$${amount}（${PLAN_LABELS.find(([key]) => key === plan)?.[1] ?? plan}）`).join("、");
}

/**
 * 星期集合的展示：全员一周是「每天」，连续区间用「至」，其余逐个列。
 * @param days - ISO 星期号
 */
function formatDays(days: readonly number[]): string {
	const sorted = [...new Set(days)].sort((left, right) => left - right);
	if (sorted.length === 7) {
		return "每天";
	}
	if (sorted.length > 2 && sorted.every((day, index) => index === 0 || day === (sorted[index - 1] ?? 0) + 1)) {
		return `${WEEKDAY_LABELS[sorted[0] ?? 0] ?? ""}至${WEEKDAY_LABELS[sorted[sorted.length - 1] ?? 0] ?? ""}`;
	}
	return sorted.map((day) => WEEKDAY_LABELS[day] ?? String(day)).join("、");
}

/**
 * 峰时倍价：`×2 · 周一至周五 01:00-04:00、06:00-10:00（UTC）`。
 *
 * 时段一律按时区标注，避免和本地时间混看——上游用 UTC 描述，账务却按本地时区判定。
 * @param value - 上游声明的峰时规则
 */
export function formatPeakPricing(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const record = value as { multiplier?: unknown; timezone?: unknown; windows?: unknown };
	const multiplier = record.multiplier;
	if (typeof multiplier !== "number" || !Number.isFinite(multiplier) || multiplier <= 1 || !Array.isArray(record.windows)) {
		return undefined;
	}
	const timezone = typeof record.timezone === "string" && record.timezone !== "" ? record.timezone : "Asia/Shanghai";
	// 同一组星期下的多个时段合成一句，星期不同的另起一句。
	const groups = new Map<string, string[]>();
	for (const window of record.windows) {
		const item = window as { days?: unknown; start?: unknown; end?: unknown };
		if (typeof item.start !== "string" || typeof item.end !== "string") {
			continue;
		}
		const days = Array.isArray(item.days) ? item.days.filter((day): day is number => typeof day === "number") : [1, 2, 3, 4, 5, 6, 7];
		const key = formatDays(days);
		const list = groups.get(key) ?? [];
		list.push(`${item.start}-${item.end}`);
		groups.set(key, list);
	}
	if (groups.size === 0) {
		return undefined;
	}
	const parts = [...groups.entries()].map(([days, spans]) => `${days} ${spans.join("、")}`);
	return `×${multiplier} · ${parts.join("；")}（${timezone}）`;
}

/**
 * 从载荷里挑出能展示的行；没有值的字段直接省略。
 * @param payload - 上游信息块
 * @param fields - 只展示这些字段（例如费用气泡只看单价，不把上下文长度混进来）
 */
export function upstreamFieldRows(payload: UpstreamModelInfoPayload, fields?: readonly string[]): UpstreamFieldRow[] {
	const info = payload.model_info;
	const allowed = fields === undefined ? undefined : new Set(fields);
	const rows: UpstreamFieldRow[] = [];
	for (const [field, label] of UPSTREAM_FIELD_LABELS) {
		if (allowed !== undefined && !allowed.has(field)) {
			continue;
		}
		const value = info?.[field];
		if (value === undefined || value === null) {
			continue;
		}
		rows.push({ field: field, label: label, value: formatUpstreamField(field, value) });
	}
	// 计价规则只进完整视图：单价气泡只看四个单价，混进额度和倍价会让人以为它们在计费字段里。
	if (allowed === undefined) {
		const monthly = formatMonthlyUsage(payload.monthly_usage);
		if (monthly !== undefined) {
			rows.push({ field: "monthly_usage", label: "月度额度", value: monthly });
		}
		const peak = formatPeakPricing(payload.peak_pricing);
		if (peak !== undefined) {
			rows.push({ field: "peak_pricing", label: "峰时倍价", value: peak });
		}
	}
	return rows;
}

/** 计费相关字段；费用位置的提示只展示这些。 */
export const UPSTREAM_PRICE_FIELDS: readonly string[] = [
	"input_cost_per_token",
	"output_cost_per_token",
	"cache_read_input_token_cost",
	"cache_creation_input_token_cost",
];

/**
 * 这个位置是否真的该显示上游提示。
 *
 * 图标是「你看到的这个值来自上游」的标记，不是「上游有资料」的入口：没有真实的
 * 上游取值时就什么都不显示，避免每个模型名、每个费用格都挂一个图标。
 * @param payload - 上游信息块；未加载时为 undefined
 * @param field - 当前展示的值对应的字段；模型名等非字段位置为 undefined
 * @param used - 调用方明确知道该值来自上游时传 true（历史行不能按当前配置推断）
 */
export function shouldShowUpstreamHint(
	payload: UpstreamModelInfoPayload | undefined,
	field: string | undefined,
	used: boolean | undefined,
): boolean {
	// 调用方明确知道是不是上游取值时以此为准；不知道（undefined）才回落到 filled_fields。
	if (used !== undefined) {
		return used;
	}
	if (payload === undefined || field === undefined) {
		return false;
	}
	return payload.filled_fields.includes(field);
}

/**
 * 抓取/过期时间的短展示（本地时区，精确到分钟）。
 * @param iso - ISO 时间
 */
export function formatFreshness(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime())
		? "—"
		: date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}
