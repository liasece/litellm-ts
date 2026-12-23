/**
 * CommandCode 的模型元信息。
 *
 * 上游 `GET /models` 只给很薄的一层：`context_length`、`display_name`、描述与
 * `supported_endpoints`，**没有**输出上限、价格或能力字段。解析器据此只填上下文与
 * 声明的端点（`protocol`），其余保持缺省——不要用静态目录的旧值冒充「上游说的」。
 *
 * 价格与峰时加价都不在目录里：这家按「信用点 = 平价美元」扣费，不分时段，实测两个完整
 * 计费周期的扣减与平价价目表只差 5.1% 和 2.3%，方向还相反。所以计费侧的峰时规则由
 * `peakPricingAuthority` 显式接管：目录没有倍率就是没有加价，不再沿用别家抄过来的配置。
 */

import { COMMANDCODE_API_BASE } from "../catalog/dynamicCatalog";
import { commandCodeWireProtocolFromEntry } from "../commandcodeEndpoints";
import type { SubscriptionAccount } from "../types";
import { asNumber, asRecord, asText, compactMetadata, extractEntries } from "./normalize";
import { fetchUpstreamJson } from "./http";
import type { UpstreamModelMetadata, UpstreamModelMetadataMap, UpstreamSourceAdapter, UpstreamSourceFetchContext } from "./types";

/** 上游模型列表路径。 */
const MODELS_PATH = "/models";

/** CommandCode 适配器。 */
export const commandcodeUpstreamAdapter: UpstreamSourceAdapter = {
	source: "commandcode",
	supported: true,
	// 目录不列倍率，因为这家根本不按峰谷计费；授权它接管，才能把「从别处抄来」的
	// 峰时窗口挡住——那层加价上游并不收，写进账里就是虚增三到四成支出。
	peakPricingAuthority: true,

	hasCredential: function (account: SubscriptionAccount): boolean {
		return asText(asRecord(account.raw)?.["api_key"]) !== undefined;
	},

	list: async function (context: UpstreamSourceFetchContext): Promise<readonly unknown[] | null> {
		const key = asText(asRecord(context.account.raw)?.["api_key"]);
		if (key === undefined) {
			return null;
		}
		const result = await fetchUpstreamJson(
			`${COMMANDCODE_API_BASE}${MODELS_PATH}`,
			{ method: "GET", headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } },
			context.fetchImpl,
			context.timeoutMs,
		);
		if (!result.ok) {
			throw new Error(result.error);
		}
		return extractEntries(result.payload, ["data", "models"]);
	},

	parse: function (entries: readonly unknown[]): UpstreamModelMetadataMap {
		const map = new Map<string, UpstreamModelMetadata>();
		for (const entry of entries) {
			const record = asRecord(entry);
			const id = asText(record?.["id"]) ?? asText(record?.["name"]);
			if (!record || id === undefined) {
				continue;
			}
			const metadata = compactMetadata({
				displayName: asText(record["name"]) ?? asText(record["display_name"]),
				description: asText(record["description"]),
				contextWindow: asNumber(record["context_length"]) ?? asNumber(record["contextLength"]),
				maxOutputTokens: asNumber(record["max_completion_tokens"]) ?? asNumber(record["max_output_tokens"]),
				// 条目自带的 supported_endpoints 是「这条模型能从哪调」的权威声明；请求侧按它
				// 选端点，否则「仅 chat」的条目会被默认路由送去 /responses 并拿到上游 400。
				protocol: commandCodeWireProtocolFromEntry(record),
				// 目录里永远没有倍率，但「看过并且没有」要显式记下来，否则和没解析过这项的
				// 旧缓存分不开，计费侧就不敢接管峰时规则。
				peakPricingEvaluated: true,
			});
			if (metadata !== undefined) {
				map.set(id, metadata);
			}
		}
		return map;
	},
};
