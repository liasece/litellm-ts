/**
 * 把上游的峰时倍价声明翻成部署 `peak_pricing` 的形状。
 *
 * OpenCode Go 在 `/models` 的 `cost.multipliers` 里用一个小 DSL 描述加价时段：
 *
 * ```json
 * {"when":{"utc_days":{"in":["mon","tue","wed","thu","fri"]},
 *          "any":[{"all":[{"utc_hours":{"gte":"01:00"}},{"utc_hours":{"lt":"04:00"}}]}]},
 *  "factor":2}
 * ```
 *
 * 这段规则和计费侧 `PeakPricingConfig` 表达的是同一件事，只差一层翻译：DSL 用 UTC 与
 * 英文星期名，配置用 IANA 时区与 ISO 星期号。翻译失败时返回 `undefined` 而不是「当成
 * 没有加价」——少收一笔钱比多收一笔钱更难事后发现，所以这里宁可交回给部署配置兜底。
 *
 * 已知的表达能力边界：`PeakPricingConfig` 只有一个 `multiplier`，所以出现两种不同倍率时
 * 无法如实表达，直接放弃翻译。节假日同理，DSL 目前没有这个字段。
 */

import type { PeakPricingConfig } from "../../../cost/CostCalculator";
import { asNumber, asRecord, asTextArray } from "./normalize";

/** DSL 里的星期英文缩写 → ISO 星期号（1 = 周一）。 */
const ISO_DAYS: Readonly<Record<string, number>> = {
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
	sun: 7,
};

/** 一个已经展开的峰时窗口；时刻是 UTC 的 `HH:mm`。 */
interface ParsedWindow {
	readonly days: readonly number[];
	readonly start: string;
	readonly end: string;
}

/**
 * 校验并透传 `HH:mm`。
 * @param value - 待校验文本
 */
function asClock(value: unknown): string | undefined {
	const text = typeof value === "string" ? value.trim() : undefined;
	if (text === undefined || !/^\d{1,2}:\d{2}$/.test(text)) {
		return undefined;
	}
	const parts = text.split(":").map(Number);
	const hours = parts[0];
	const minutes = parts[1];
	if (hours === undefined || minutes === undefined || !Number.isInteger(hours) || !Number.isInteger(minutes)) {
		return undefined;
	}
	if (hours > 24 || minutes > 59) {
		return undefined;
	}
	return text.length === 4 ? `0${text}` : text;
}

/**
 * 解析星期名列表。
 * @param value - `utc_days` 节点
 * @returns ISO 星期号数组；无法识别时为 undefined
 */
function asIsoDays(value: unknown): readonly number[] | undefined {
	const names = asTextArray(asRecord(value)?.["in"]);
	if (names === undefined || names.length === 0) {
		return undefined;
	}
	const days: number[] = [];
	for (const name of names) {
		const day = ISO_DAYS[name.trim().toLowerCase()];
		if (day === undefined) {
			return undefined;
		}
		if (!days.includes(day)) {
			days.push(day);
		}
	}
	return days.sort((left, right) => left - right);
}

/**
 * 从一组条件里取出唯一一段营业时间。
 *
 * 只接受 `utc_hours` 的 `gte` / `lt` 组合：多个条件取交集（`gte` 取最大值，`lt` 取最小值），
 * 出现无法理解的节点就放弃。上游若换成星期级的分支，宁可让配置兜底也不猜。
 * @param conditions - `all` 里的条件数组
 */
function asHourWindow(conditions: readonly unknown[]): { readonly start: string; readonly end: string } | undefined {
	let start: string | undefined;
	let end: string | undefined;
	for (const condition of conditions) {
		const hours = asRecord(asRecord(condition)?.["utc_hours"]);
		if (hours === undefined) {
			return undefined;
		}
		for (const key of Object.keys(hours)) {
			if (key !== "gte" && key !== "lt") {
				return undefined;
			}
		}
		const gte = asClock(hours["gte"]);
		const lt = asClock(hours["lt"]);
		if (hours["gte"] !== undefined && gte === undefined) {
			return undefined;
		}
		if (hours["lt"] !== undefined && lt === undefined) {
			return undefined;
		}
		if (gte !== undefined && (start === undefined || gte > start)) {
			start = gte;
		}
		if (lt !== undefined && (end === undefined || lt < end)) {
			end = lt;
		}
	}
	return start === undefined || end === undefined || start >= end ? undefined : { start: start, end: end };
}

/**
 * 把一个 `when` 节点展开成若干窗口。
 * @param when - DSL 的 `when` 节点
 * @returns 窗口数组；无法理解时为 undefined
 */
function asWindows(when: unknown): readonly ParsedWindow[] | undefined {
	const record = asRecord(when);
	if (record === undefined) {
		return undefined;
	}
	const days = record["utc_days"] === undefined ? [1, 2, 3, 4, 5, 6, 7] : asIsoDays(record["utc_days"]);
	const person = record["utc_hours"];
	if (days === undefined) {
		return undefined;
	}
	// 直接写在 when 上的时段：`{utc_days, utc_hours}` 这种扁平写法。
	if (person !== undefined) {
		const window = asHourWindow([{ utc_hours: person }]);
		return window === undefined ? undefined : [{ days: days, start: window.start, end: window.end }];
	}
	const any = record["any"];
	if (!Array.isArray(any)) {
		return undefined;
	}
	const windows: ParsedWindow[] = [];
	for (const branch of any) {
		const conditions = asRecord(branch)?.["all"];
		if (!Array.isArray(conditions)) {
			return undefined;
		}
		const records = conditions.map((condition) => asRecord(condition));
		// 不认识的节点整条放弃：猜错方向就会少收或多收。
		if (records.some((condition) => condition === undefined)) {
			return undefined;
		}
		for (const condition of records) {
			for (const key of Object.keys(condition ?? {})) {
				if (key !== "utc_days" && key !== "utc_hours") {
					return undefined;
				}
			}
		}
		// 分支自己带星期时以分支为准，否则继承外层的。
		const dayNode = records.map((condition) => condition?.["utc_days"]).find((value) => value !== undefined);
		const branchDays = dayNode === undefined ? days : asIsoDays(dayNode);
		const hourConditions = (records ?? []).filter((condition) => condition?.["utc_hours"] !== undefined);
		const window = asHourWindow(hourConditions);
		if (branchDays === undefined || window === undefined) {
			return undefined;
		}
		windows.push({ days: branchDays, start: window.start, end: window.end });
	}
	return windows.length === 0 ? undefined : windows;
}

/**
 * 解析 `cost.multipliers`。
 * @param value - 模型条目里的 `cost.multipliers`
 * @returns 归一化峰时配置；没有声明、只有一档以下倍率、或无法如实表达时为 undefined
 */
export function parseCostMultipliers(value: unknown): PeakPricingConfig | undefined {
	if (!Array.isArray(value) || value.length === 0) {
		return undefined;
	}
	const factors = new Set<number>();
	const windows: ParsedWindow[] = [];
	for (const entry of value) {
		const record = asRecord(entry);
		const factor = asNumber(record?.["factor"]);
		if (record === undefined || factor === undefined || !(factor > 1)) {
			return undefined;
		}
		factors.add(factor);
		const expanded = asWindows(record["when"]);
		if (expanded === undefined) {
			return undefined;
		}
		windows.push(...expanded);
	}
	// 计费侧只认单一倍率；出现两种倍率时与其挑一个，不如让部署配置兜底。
	if (factors.size !== 1) {
		return undefined;
	}
	const multiplier = [...factors][0] ?? 1;
	const deduped: ParsedWindow[] = [];
	for (const window of windows) {
		const exists = deduped.some(
			(candidate) =>
				candidate.start === window.start && candidate.end === window.end && candidate.days.join(",") === window.days.join(","),
		);
		if (!exists) {
			deduped.push(window);
		}
	}
	if (deduped.length === 0) {
		return undefined;
	}
	return {
		timezone: "UTC",
		windows: deduped.map((window) => ({ days: [...window.days], start: window.start, end: window.end })),
		multiplier: multiplier,
	};
}

/**
 * 解析 `go.monthly_usage`：档位名 → 该模型在该档位下的月度额度（美元）。
 * @param value - 模型条目里的 `go.monthly_usage`
 * @returns 只保留正数档位；没有可用档位时为 undefined
 */
export function parseMonthlyUsage(value: unknown): Readonly<Record<string, number>> | undefined {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	const usage: Record<string, number> = {};
	for (const [plan, amount] of Object.entries(record)) {
		const number = asNumber(amount);
		if (number !== undefined && number > 0) {
			usage[plan] = number;
		}
	}
	return Object.keys(usage).length === 0 ? undefined : usage;
}
