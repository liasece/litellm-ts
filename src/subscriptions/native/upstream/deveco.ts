/**
 * DevEco Code 的上游元信息。
 *
 * 元信息来自账号级 `modelConfig`，与请求侧共用 {@link fetchDevecoModelConfig} 的解析，
 * 避免「目录能选」和「元信息能查」两套字段口径。DevEco 的内置模型全部免费，因此
 * 这里显式写 0 价：只写上下文窗口而不写价格，会让部署上的手写价格或空价继续生效。
 */

import { fetchDevecoModelConfig } from "../catalog/devecoCatalog";
import type { SubscriptionAccount } from "../types";
import { asNumber, asRecord, asText, asTextArray, compactMetadata } from "./normalize";
import type { UpstreamModelMetadata, UpstreamModelMetadataMap, UpstreamSourceAdapter, UpstreamSourceFetchContext } from "./types";

/**
 * 解析一条目录条目；同时接受归一化条目与上游原始条目。
 * @param entry - 目录条目
 */
function parseEntry(entry: unknown): { id: string; metadata: UpstreamModelMetadata } | undefined {
	const record = asRecord(entry);
	if (!record) {
		return undefined;
	}
	const id = asText(record["id"]) ?? asText(record["model_id"]);
	if (!id) {
		return undefined;
	}
	const modalities = asTextArray(record["inputModalities"] ?? record["input_modalities"]);
	const reasoningLevels = asTextArray(record["reasoningLevels"] ?? record["reasoning_levels"]);
	const metadata = compactMetadata({
		displayName: asText(record["displayName"]) ?? id,
		contextWindow: asNumber(record["contextWindow"] ?? record["context_window"]),
		maxOutputTokens: asNumber(record["maxOutputTokens"] ?? record["output"]),
		// DevEco 的内置模型不按 token 计费；0 是事实，不是「未知」。
		inputCostPerToken: 0,
		outputCostPerToken: 0,
		cacheReadCostPerToken: 0,
		cacheWriteCostPerToken: 0,
		supportsReasoning: record["reasoning"] === true || asText(record["thinking_mode"]) === "on",
		supportsTools: record["tools"] === true || asText(record["tool_call_mode"]) === "tool_calls",
		supportsVision: modalities === undefined ? undefined : modalities.includes("image"),
		inputModalities: modalities,
		reasoningLevels: reasoningLevels,
		family: asText(record["group"]) ?? asText(record["group_name"]),
		protocol: "chat",
	});
	return metadata === undefined ? undefined : { id: id, metadata: metadata };
}

/** DevEco Code 上游元信息适配器。 */
export const devecoUpstreamAdapter: UpstreamSourceAdapter = {
	source: "deveco",
	supported: true,

	hasCredential: function (account: SubscriptionAccount): boolean {
		return asText(asRecord(account.raw)?.["access_token"]) !== undefined;
	},

	list: async function (context: UpstreamSourceFetchContext): Promise<readonly unknown[] | null> {
		const accessToken = asText(asRecord(context.account.raw)?.["access_token"]);
		if (accessToken === undefined) {
			return null;
		}
		try {
			return await fetchDevecoModelConfig(accessToken, context.fetchImpl, context.timeoutMs);
		} catch (error) {
			// 服务层只认 Error；ApiError 的 message 已经去掉凭据，可以直接带出。
			throw error instanceof Error ? error : new Error("DevEco Code 模型目录请求失败");
		}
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
