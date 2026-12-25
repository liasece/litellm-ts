import { setLocale } from "../../platform/i18n/Locale";
import { describe, expect, it } from "vitest";
import { DEFAULT_PRICE_SETTINGS, formatPrice, type ExchangeRates, type PriceDisplaySettings } from "./PriceDisplaySupport";

const usd: PriceDisplaySettings = { ...DEFAULT_PRICE_SETTINGS, modelCurrencies: {} };
const cny: PriceDisplaySettings = { ...DEFAULT_PRICE_SETTINGS, currency: "CNY", modelCurrencies: {} };
const exchange: ExchangeRates = {
	rates: { USD: 1, CNY: 7.2 },
	date: new Date().toISOString().slice(0, 10),
	fetchedAt: Date.now(),
	source: DEFAULT_PRICE_SETTINGS.source,
};

describe("紧凑金额格式", () => {
	it("按三位有效数字收口，缩放后不再保留六位小数", () => {
		expect(formatPrice(499.9275, usd, null, "compact")).toBe("$500");
		expect(formatPrice(1234.567891, usd, null, "compact")).toBe("$1.23k");
		expect(formatPrice(0.0123456, usd, null, "compact")).toBe("$0.0123");
		expect(formatPrice(0, usd, null, "compact")).toBe("$0");
	});

	it("先换算币种再收有效数字，币种前缀不会把轴标签撑长", () => {
		expect(formatPrice(1000, cny, exchange, "compact")).toBe("CNY 7.2k");
	});

	it("非紧凑金额仍按调用方要求的小数位显示", () => {
		expect(formatPrice(1234.567891, usd, null, 2)).toBe("$1,234.57");
	});
});

describe("有效数字金额格式", () => {
	it("小额费用不补无意义的尾零", () => {
		expect(formatPrice(0.0031, usd, null, "significant")).toBe("$0.0031");
		expect(formatPrice(0.05, usd, null, "significant")).toBe("$0.05");
	});

	it("极小费用保留它自己的有效位，不被抹成近似零", () => {
		expect(formatPrice(0.00000012, usd, null, "significant")).toBe("$0.00000012");
		expect(formatPrice(1e-13, usd, null, "significant")).toBe("< $0.000001");
	});

	it("大额费用同样收在六位有效数字", () => {
		expect(formatPrice(1234.567891, usd, null, "significant")).toBe("$1,234.57");
		expect(formatPrice(0, usd, null, "significant")).toBe("$0");
	});

	it("先换算币种再收有效数字", () => {
		expect(formatPrice(0.0031, cny, exchange, "significant")).toBe("CNY 0.02232");
	});
});

it("缺少汇率时切换语言会更新提示，美元金额和其他币种的显示规则保持不变", () => {
	try {
		setLocale("zh-CN");
		expect(formatPrice(12, cny, null)).toContain("CNY 汇率不可用");
		expect(formatPrice(12, usd, null)).toBe("$12.0000");
		setLocale("en-US");
		expect(formatPrice(12, cny, null)).toContain("CNY rate unavailable");
		expect(formatPrice(12, usd, null)).toBe("$12.0000");
	} finally {
		setLocale("en-US");
	}
});
