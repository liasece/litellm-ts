/**
 * 上游计价规则的展示测试。
 *
 * 上游把「每个模型能花多少钱」和「哪个时段翻倍」写在同一份目录里，界面要如实转述，
 * 尤其不能把模型级月度额度说成账号级额度，也不能把 UTC 时段当成本地时间。
 */

import { setLocale } from "../../platform/i18n/Locale";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatMonthlyUsage, formatPeakPricing, upstreamFieldRows, type UpstreamModelInfoPayload } from "./UpstreamModelInfoModels";

/**
 * 造一份上游信息块。
 * @param patch - 要在默认块上覆盖的字段
 */
function payload(patch: Partial<UpstreamModelInfoPayload>): UpstreamModelInfoPayload {
	return {
		source: "opencode-go",
		upstream_model: "deepseek-v4.1-flash",
		status: "ok",
		stale: false,
		fetched_at: "2026-12-06T00:00:00.000Z",
		expires_at: "2026-12-06T04:00:00.000Z",
		model_info: null,
		raw: null,
		filled_fields: [],
		...patch,
	};
}

beforeEach(() => setLocale("zh-CN"));
afterEach(() => setLocale("en-US"));

it("切换语言时保留上游时区、倍率、原始档位名和金额", () => {
	const pricing = { multiplier: 2, timezone: "UTC", windows: [{ days: [1, 2, 3, 4, 5], start: "01:00", end: "04:00" }] };
	const chinese = formatPeakPricing(pricing);
	setLocale("en-US");
	expect(formatPeakPricing(pricing)).toMatch(/^×2 · [A-Za-z]+ to [A-Za-z]+ 01:00-04:00 \(UTC\)$/);
	expect(formatMonthlyUsage({ "go-max": 300 })).toBe("$300 (go-max)");
	setLocale("zh-CN");
	expect(formatPeakPricing(pricing)).toBe(chinese);
});

describe("档位月度额度", () => {
	it("按 Go、Go Plus 的顺序展示", () => {
		expect(formatMonthlyUsage({ "go-plus": 200, go: 100, "go-teams": 105 })).toBe("$100（Go）、$200（Go Plus）、$105（Go Teams）");
	});

	it("忽略非正数与未知档位仍然展示", () => {
		expect(formatMonthlyUsage({ go: 100, "go-max": 300, broken: 0 })).toBe("$100（Go）、$300（go-max）");
	});

	it("没有额度时不给空字符串", () => {
		expect(formatMonthlyUsage(undefined)).toBeUndefined();
		expect(formatMonthlyUsage({})).toBeUndefined();
	});
});

describe("峰时倍价", () => {
	it("多个时段合到同一句，并标注时区", () => {
		expect(
			formatPeakPricing({
				multiplier: 2,
				timezone: "UTC",
				windows: [
					{ days: [1, 2, 3, 4, 5], start: "01:00", end: "04:00" },
					{ days: [1, 2, 3, 4, 5], start: "06:00", end: "10:00" },
				],
			}),
		).toBe("×2 · 周一至周五 01:00-04:00、06:00-10:00（UTC）");
	});

	it("全天与零散星期分别用「每天」和顿号", () => {
		expect(
			formatPeakPricing({
				multiplier: 1.5,
				windows: [
					{ days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "08:00" },
					{ days: [1, 3], start: "20:00", end: "22:00" },
				],
			}),
		).toBe("×1.5 · 每天 00:00-08:00；周一、周三 20:00-22:00（Asia/Shanghai）");
	});

	it("倍率不大于一时不展示", () => {
		expect(formatPeakPricing({ multiplier: 1, windows: [{ days: [1], start: "01:00", end: "02:00" }] })).toBeUndefined();
	});
});

describe("展示行", () => {
	it("完整视图带上额度与倍价，单价气泡不带", () => {
		const record = payload({
			model_info: { input_cost_per_token: 1.5e-7 },
			monthly_usage: { go: 100 },
			peak_pricing: { multiplier: 2, timezone: "UTC", windows: [{ days: [1, 2, 3, 4, 5], start: "01:00", end: "04:00" }] },
		});
		const labels = upstreamFieldRows(record).map((row) => row.label);
		expect(labels).toEqual(["输入单价", "月度额度", "峰时倍价"]);
		const priceOnly = upstreamFieldRows(record, ["input_cost_per_token"]).map((row) => row.field);
		expect(priceOnly).toEqual(["input_cost_per_token"]);
	});

	it("只有额度没有单价时也能出行", () => {
		const rows = upstreamFieldRows(payload({ monthly_usage: { go: 100 } }));
		expect(rows.map((row) => row.value)).toEqual(["$100（Go）"]);
	});
});
