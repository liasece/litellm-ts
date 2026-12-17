/**
 * OpenKodo 的模型元信息。
 *
 * 公开目录 `GET /api/public/models` 无需凭据，包含对话模型的上下文、输出上限、
 * 推理档位、能力、上下文长度与价格。价格字段是「微美元 / 百万 token」，这里
 * 换算成 per-token 并同时写入当前价、缓存价与长上下文阶梯价。
 *
 * DeepSeek 模型有低谷价：公开目录同时给出标准价与 offpeak 价。计费侧
 * `PeakPricingConfig` 的基础价是空闲价、峰时乘倍率，所以这里把基础价写成 offpeak
 * 价，并把公开文档声明的峰时窗口（北京时间工作日 09:00–12:00、14:00–18:00）
 * 与国务院公布的法定节假日交给计费器。其他模型没有 offpeak 价格，不设峰时规则。
 */

import type { PeakPricingConfig } from "../../../types/pricing";
import { OPENKODO_PUBLIC_MODELS_URL } from "../catalog/dynamicCatalog";
import { isOpenKodoChatEntry, openKodoProtocolFromRecord } from "../openkodoProtocol";
import type { SubscriptionAccount } from "../types";
import { asNumber, asRecord, asText, asTextArray, compactMetadata, extractEntries } from "./normalize";
import { fetchUpstreamJson } from "./http";
import type {
	UpstreamModelMetadata,
	UpstreamModelMetadataMap,
	UpstreamModelPriceTier,
	UpstreamSourceAdapter,
	UpstreamSourceFetchContext,
} from "./types";

/**
 * OpenKodo 的 DeepSeek 低谷时段（官方文档：工作日 01:00–04:00 与 06:00–10:00 UTC，
 * 即北京时间 09:00–12:00 与 14:00–18:00；周末与法定节假日全天空闲）。
 */
const OPENKODO_PEAK_WINDOWS: PeakPricingConfig["windows"] = [
	{ days: [1, 2, 3, 4, 5], start: "09:00", end: "12:00" },
	{ days: [1, 2, 3, 4, 5], start: "14:00", end: "18:00" },
];

/**
 * 中国法定节假日（含周末在内的官方放假区间）。
 *
 * 来自国务院办公厅 2026 / 2027 年部分节假日安排通知；国家在每年 11 月左右公布
 * 下一年度安排，届时要补下一年的日期。窗口只落在工作日，因此列周末不影响结果。
 */
const OPENKODO_HOLIDAYS: readonly string[] = [
	// 2026
	"2026-01-01",
	"2026-01-02",
	"2026-01-03",
	"2026-02-15",
	"2026-02-16",
	"2026-02-17",
	"2026-02-18",
	"2026-02-19",
	"2026-02-20",
	"2026-02-21",
	"2026-02-22",
	"2026-02-23",
	"2026-04-04",
	"2026-04-05",
	"2026-04-06",
	"2026-05-01",
	"2026-05-02",
	"2026-05-03",
	"2026-05-04",
	"2026-05-05",
	"2026-06-19",
	"2026-06-20",
	"2026-06-21",
	"2026-09-25",
	"2026-09-26",
	"2026-09-27",
	"2026-10-01",
	"2026-10-02",
	"2026-10-03",
	"2026-10-04",
	"2026-10-05",
	"2026-10-06",
	"2026-10-07",
	// 2027
	"2027-01-01",
	"2027-01-02",
	"2027-01-03",
	"2027-02-05",
	"2027-02-06",
	"2027-02-07",
	"2027-02-08",
	"2027-02-09",
	"2027-02-10",
	"2027-02-11",
	"2027-02-12",
	"2027-02-13",
	"2027-04-03",
	"2027-04-04",
	"2027-04-05",
	"2027-05-01",
	"2027-05-02",
	"2027-05-03",
	"2027-05-04",
	"2027-05-05",
	"2027-06-09",
	"2027-09-15",
	"2027-10-01",
	"2027-10-02",
	"2027-10-03",
	"2027-10-04",
	"2027-10-05",
	"2027-10-06",
	"2027-10-07",
];

/**
 * 微美元 / 百万 token → per-token（USD）。
 * @param microsPerMillion - 上游价格字段
 */
function perToken(microsPerMillion: number | undefined): number | undefined {
	return microsPerMillion === undefined ? undefined : microsPerMillion / 1_000_000_000_000;
}

/**
 * 取一个价格字段的标准价：上游发布 offpeak 时以它为基础价（低价），否则用标准价。
 * @param record - 目录条目
 * @param offpeakField - offpeak 字段名
 * @param baseField - 标准价字段名
 */
function standardPrice(record: Record<string, unknown>, offpeakField: string, baseField: string): number | undefined {
	const offpeak = asNumber(record[offpeakField]);
	if (offpeak !== undefined && offpeak > 0) {
		return offpeak;
	}
	return asNumber(record[baseField]);
}

/**
 * 从标准价与 offpeak 价的比值得到峰时倍率。
 *
 * 三个价格字段声明了同一倍率才采用；不一致时宁可退回写死的文档口径也不乱推。
 * 没有 offpeak 价的模型返回 undefined（没有峰谷规则）。
 * @param record - 目录条目
 */
function peakMultiplier(record: Record<string, unknown>): number | undefined {
	const pairs: ReadonlyArray<readonly [string, string]> = [
		["offpeak_input_price_micros_per_mtok", "input_price_micros_per_mtok"],
		["offpeak_output_price_micros_per_mtok", "output_price_micros_per_mtok"],
		["offpeak_cached_input_price_micros_per_mtok", "cached_input_price_micros_per_mtok"],
	];
	let factor: number | undefined;
	for (const [offpeakField, baseField] of pairs) {
		const offpeak = asNumber(record[offpeakField]);
		const base = asNumber(record[baseField]);
		if (offpeak === undefined || base === undefined || offpeak <= 0 || base <= offpeak) {
			continue;
		}
		const candidate = base / offpeak;
		if (factor === undefined) {
			factor = candidate;
		} else if (Math.abs(factor - candidate) > 1e-9) {
			return undefined;
		}
	}
	return factor !== undefined && factor > 1 ? factor : undefined;
}

/**
 * 构造该模型的峰时配置。
 * @param multiplier - 标准价相对 offpeak 价的倍率
 */
function openKodoPeakPricing(multiplier: number): PeakPricingConfig {
	return {
		timezone: "Asia/Shanghai",
		windows: OPENKODO_PEAK_WINDOWS,
		multiplier: multiplier,
		holidays: OPENKODO_HOLIDAYS,
	};
}

/**
 * 解析长上下文阶梯价。
 *
 * `high_rate_threshold_tokens` 非零时，输入 token 严格超过该值整单切换为 `high_*`
 * 单价；阈值字段为 0 表示没有这一档。缺的高价字段按标准价缺省。
 * @param record - 目录条目
 * @param fallbacks - 标准价（per token）
 */
function parsePriceTier(
	record: Record<string, unknown>,
	fallbacks: {
		readonly input: number | undefined;
		readonly output: number | undefined;
		readonly cacheRead: number | undefined;
		readonly cacheWrite: number | undefined;
	},
): UpstreamModelPriceTier | undefined {
	const threshold = asNumber(record["high_rate_threshold_tokens"]);
	if (threshold === undefined || threshold <= 0) {
		return undefined;
	}
	const highInput = asNumber(record["high_input_price_micros_per_mtok"]);
	const highOutput = asNumber(record["high_output_price_micros_per_mtok"]);
	if (!((highInput ?? 0) > 0 || (highOutput ?? 0) > 0)) {
		return undefined;
	}
	const input = perToken(highInput) ?? fallbacks.input;
	const output = perToken(highOutput) ?? fallbacks.output;
	const cacheRead = perToken(asNumber(record["high_cached_input_price_micros_per_mtok"])) ?? fallbacks.cacheRead;
	const cacheWrite =
		perToken(asNumber(record["high_cache_write_price_micros_per_mtok"])) ??
		perToken(asNumber(record["high_cache_creation_price_micros_per_mtok"])) ??
		fallbacks.cacheWrite;
	return {
		thresholdTokens: threshold,
		...(input === undefined ? {} : { inputCostPerToken: input }),
		...(output === undefined ? {} : { outputCostPerToken: output }),
		...(cacheRead === undefined ? {} : { cacheReadCostPerToken: cacheRead }),
		...(cacheWrite === undefined ? {} : { cacheWriteCostPerToken: cacheWrite }),
	};
}

/**
 * 目录描述字段可能是字符串或多语言对象。
 * @param value - description 字段
 */
function descriptionOf(value: unknown): string | undefined {
	const direct = asText(value);
	if (direct !== undefined) {
		return direct;
	}
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	return asText(record["en"]) ?? asText(record["zh"]) ?? asText(Object.values(record).find((item) => typeof item === "string"));
}

/**
 * 解析一个公开目录条目。
 * @param entry - `models[]` 的一项
 */
function parseEntry(entry: unknown): { id: string; metadata: UpstreamModelMetadata } | undefined {
	const record = asRecord(entry);
	if (record === undefined || !isOpenKodoChatEntry(record)) {
		return undefined;
	}
	const id = asText(record["code"]) ?? asText(record["id"]);
	if (id === undefined) {
		return undefined;
	}
	const input = standardPrice(record, "offpeak_input_price_micros_per_mtok", "input_price_micros_per_mtok");
	const output = standardPrice(record, "offpeak_output_price_micros_per_mtok", "output_price_micros_per_mtok");
	const cacheRead = standardPrice(record, "offpeak_cached_input_price_micros_per_mtok", "cached_input_price_micros_per_mtok");
	const cacheWrite = standardPrice(record, "offpeak_cache_write_price_micros_per_mtok", "cache_write_price_micros_per_mtok");
	const capabilities = asTextArray(record["capabilities"]) ?? [];
	const architecture = asRecord(record["architecture"]);
	const inputModalities = asTextArray(architecture?.["input_modalities"]);
	const outputModalities = asTextArray(architecture?.["output_modalities"]);
	const reasoning = asRecord(record["reasoning"]);
	const reasoningLevels = asTextArray(reasoning?.["efforts"]) ?? asTextArray(record["reasoning_efforts"]);
	const hasCapability = (name: string): boolean => capabilities.some((item) => item.toLowerCase() === name);
	const factor = peakMultiplier(record);
	const tier = parsePriceTier(record, {
		input: perToken(input),
		output: perToken(output),
		cacheRead: perToken(cacheRead),
		cacheWrite: perToken(cacheWrite),
	});
	const supportsVision = hasCapability("vision") || (inputModalities?.includes("image") ?? false);
	const supportsReasoning = reasoning?.["supported"] === true || hasCapability("reasoning");
	const metadata = compactMetadata({
		displayName: asText(record["name"]),
		description: descriptionOf(record["description"]),
		contextWindow: asNumber(record["context_window"]),
		maxOutputTokens: asNumber(record["max_output"]),
		inputCostPerToken: perToken(input),
		outputCostPerToken: perToken(output),
		cacheReadCostPerToken: perToken(cacheRead),
		cacheWriteCostPerToken: perToken(cacheWrite),
		supportsTools: hasCapability("tools") ? true : undefined,
		supportsReasoning: supportsReasoning ? true : undefined,
		supportsStructuredOutput: hasCapability("structured") ? true : undefined,
		supportsVision: supportsVision ? true : undefined,
		inputModalities: inputModalities,
		outputModalities: outputModalities,
		reasoningLevels: reasoningLevels,
		family: asText(record["family"]),
		protocol: openKodoProtocolFromRecord(record),
		peakPricing: factor === undefined ? undefined : openKodoPeakPricing(factor),
		peakPricingEvaluated: true,
		priceTiers: tier === undefined ? undefined : [tier],
		releaseDate: asText(record["created_at"]),
	});
	return metadata === undefined ? undefined : { id: id, metadata: metadata };
}

/** OpenKodo 适配器。 */
export const openKodoUpstreamAdapter: UpstreamSourceAdapter = {
	source: "openkodo",
	supported: true,
	// 公开目录给出 offpeak 价与声明，没有 offpeak 价的模型就是没有峰时加价；
	// 因此峰时规则以目录为准，部署上手写的 peak_pricing 只在从未抓到目录时兜底。
	peakPricingAuthority: true,

	hasCredential: function (account: SubscriptionAccount): boolean {
		return asText(account.raw["api_key"]) !== undefined;
	},

	list: async function (context: UpstreamSourceFetchContext): Promise<readonly unknown[] | null> {
		const result = await fetchUpstreamJson(
			OPENKODO_PUBLIC_MODELS_URL,
			{ method: "GET", headers: { Accept: "application/json" } },
			context.fetchImpl,
			context.timeoutMs,
		);
		if (!result.ok) {
			throw new Error(result.error);
		}
		return extractEntries(result.payload, ["models", "data"]);
	},

	parse: function (entries: readonly unknown[]): UpstreamModelMetadataMap {
		const map = new Map<string, UpstreamModelMetadata>();
		for (const entry of entries) {
			const parsed = parseEntry(entry);
			if (parsed !== undefined) {
				map.set(parsed.id, parsed.metadata);
			}
		}
		return map;
	},
};
