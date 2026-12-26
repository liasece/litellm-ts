import { fixedNumberFormat } from "./NumberFormats";
import { t, type Message } from "../../platform/i18n/Locale";

// A failed source check can remain visible while the user switches languages.
export class ExchangeRateError extends Error {
	constructor(
		readonly reason: Message,
		readonly values?: Readonly<Record<string, number>>,
	) {
		super(reason);
	}
}

export const DEFAULT_RATE_SOURCE = "https://api.frankfurter.dev/v1/latest?base=USD";

export interface PriceDisplaySettings {
	currency: string;
	modelCurrencies: Record<string, string>;
	source: string;
}
export interface ExchangeRates {
	rates: Record<string, number>;
	date: string;
	fetchedAt: number;
	source: string;
}
export const DEFAULT_PRICE_SETTINGS: PriceDisplaySettings = {
	currency: "USD",
	modelCurrencies: {},
	source: DEFAULT_RATE_SOURCE,
};

export function validateSource(source: string): string {
	if (!URL.canParse(source))
		throw new ExchangeRateError("The exchange rate source must be an HTTPS URL without credentials or a fragment.");
	const url = new URL(source);
	if (url.protocol !== "https:" || url.username || url.password || url.hash) {
		throw new ExchangeRateError("The exchange rate source must be an HTTPS URL without credentials or a fragment.");
	}
	return url.toString();
}

export function parseExchangeRates(data: unknown, source: string, now = Date.now()): ExchangeRates {
	const rates: Record<string, number> = { USD: 1 };
	let date = "";
	const add = (code: unknown, rate: unknown, day: unknown) => {
		if (
			typeof code !== "string" ||
			!/^[A-Z]{3}$/.test(code.toUpperCase()) ||
			typeof rate !== "number" ||
			!Number.isFinite(rate) ||
			rate <= 0 ||
			typeof day !== "string" ||
			!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
			!Number.isFinite(Date.parse(day)) ||
			Date.parse(day) > now + 86400000
		) {
			throw new ExchangeRateError("The exchange rate source returned an invalid currency, rate or date.");
		}
		rates[code.toUpperCase()] = rate;
		if (!date || day < date) date = day;
	};
	if (Array.isArray(data)) {
		for (const row of data) {
			if (!row || String(row.base).toUpperCase() !== "USD") throw new ExchangeRateError("The base currency must be USD.");
			add(row.quote, row.rate, row.date);
		}
	} else if (data && typeof data === "object") {
		const obj = data as Record<string, unknown>;
		if (String(obj.base).toUpperCase() !== "USD" || !obj.rates || typeof obj.rates !== "object") {
			throw new ExchangeRateError("The response must include rates and use USD as the base currency.");
		}
		for (const [code, rate] of Object.entries(obj.rates)) add(code, rate, obj.date);
	} else throw new ExchangeRateError("Unrecognized exchange rate response.");
	if (!date || Object.keys(rates).length < 2 || rates.USD !== 1) throw new ExchangeRateError("Exchange rate data is incomplete.");
	if (now - Date.parse(date) > 10 * 86400000) throw new ExchangeRateError("Exchange rates are more than 10 days old.");
	return { rates, date, fetchedAt: now, source };
}

export interface ModelPriceFields {
	model_id?: string | null;
	model_name?: string | null;
	model_group?: string | null;
	model?: string | null;
	model_info?: { id?: string | null } | null;
}
export type ModelPriceIdentity = string | ModelPriceFields;
export function targetCurrency(settings: PriceDisplaySettings, model?: ModelPriceIdentity): string {
	const keys =
		typeof model === "string"
			? [model]
			: model
				? [model.model_info?.id, model.model_id, model.model_name, model.model_group, model.model]
				: [];
	for (const key of keys)
		if (key && Object.prototype.hasOwnProperty.call(settings.modelCurrencies, key) && settings.modelCurrencies[key])
			return settings.modelCurrencies[key];
	return settings.currency;
}

const significantPrice = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 });
const compactPrice = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });
export function formatPrice(
	value: number | string | null | undefined,
	settings: PriceDisplaySettings,
	exchange: ExchangeRates | null,
	decimals: number | "compact" | "significant" = 4,
	model?: ModelPriceIdentity,
	now = Date.now(),
): string {
	if (value == null || value === "" || !Number.isFinite(Number(value))) return "-";
	const currency = targetCurrency(settings, model);
	const rate =
		currency === "USD"
			? 1
			: exchange?.source === settings.source && now - Date.parse(exchange.date) <= 10 * 86400000
				? exchange.rates[currency]
				: undefined;
	if (!rate) return t("— ({currency} rate unavailable)", { currency });
	const amount = Number(value) * rate;
	if (!Number.isFinite(amount)) return "-";
	const symbol = currency === "USD" ? "$" : currency + " ";
	if (decimals === "significant") {
		/*
		 * 有效数字格式给逐笔金额用：账单里一次请求的费用量级横跨六个数量级，固定小数位
		 * 在两端都错。$0.0031 写成八位小数是 “$0.00310000”，五个零没有信息量；$0.00000012
		 * 按八位小数又会显示成 “< $0.00000001”，把真实存在的费用抹成近似零。
		 * 六位有效数字既保留费用能分辨的精度，又让每个量级都显示它自己的位数。
		 */
		if (amount === 0) return symbol + "0";
		const magnitude = Math.abs(amount);
		/*
		 * 只有小到六位有效数字也写不出来的金额才降级成 “< $0.000001”。门槛取 1e-12 而不是
		 * 1e-6：1e-7 这类费用虽然是零头，但它是真实发生的钱，显示成近似零会让人以为没计费。
		 */
		if (magnitude < 1e-12) return `${amount < 0 ? "> -" : "< "}${symbol}0.000001`;
		return symbol + significantPrice.format(amount);
	}
	if (decimals === "compact") {
		/*
		 * 紧凑格式专门给坐标轴和窄格子用，所以按**有效数字**收口，而不是固定保留几位小数。
		 * 固定小数位会在缩放后留下 “$1.234568k” 这种七位有效数字：它比不缩写的 “$1234.57”
		 * 还长，放进纵轴左槽会被卡片边缘裁掉。三位有效数字足够区分相邻刻度，又让最常见的
		 * 几百、几千量级保持在五六个字符以内。
		 */
		const magnitude = Math.abs(amount),
			compact = (divisor: number, suffix: string) => symbol + compactPrice.format(amount / divisor) + suffix;
		if (magnitude >= 1000000) return compact(1000000, "M");
		if (magnitude >= 1000) return compact(1000, "k");
		if (magnitude === 0) return symbol + "0";
		if (magnitude >= 0.000001) return symbol + compactPrice.format(amount);
		decimals = 6;
	}
	if (amount !== 0 && Math.abs(amount) < 10 ** -decimals) {
		return `${amount < 0 ? "> -" : "< "}${symbol}${(10 ** -decimals).toFixed(decimals)}`;
	}
	return symbol + fixedNumberFormat(decimals).format(amount);
}
