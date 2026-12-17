/**
 * 上游模型元信息：归一化结构与解析器契约。
 *
 * 九家上游给出的字段名、单位、嵌套层级都不相同（OpenCode 是 `limit.output` 与百万
 *  token 单价，Codex 是 `context_window`，CommandCode 只有 `context_length`）。这里
 * 定义代理内部唯一的形状：字段全部可选，解析器只填上游真的给出的部分，缺的保持
 * `undefined`——「上游没说不等于上游说没有」。
 */

import type { PeakPricingConfig } from "../../../types/pricing";
import type { SubscriptionAccount, SubscriptionSource, SubscriptionWireProtocol } from "../types";

/** 归一化后的上游模型元信息；每个字段都可缺省。 */
export interface UpstreamModelMetadata {
	/** 上游展示名。 */
	readonly displayName?: string;
	/** 上游描述。 */
	readonly description?: string;
	/** 上下文窗口（tokens）。 */
	readonly contextWindow?: number;
	/** 单次最大输出（tokens）。 */
	readonly maxOutputTokens?: number;
	/** 输入单价（per token，已从百万 token 单价换算）。 */
	readonly inputCostPerToken?: number;
	/** 输出单价（per token）。 */
	readonly outputCostPerToken?: number;
	/** 缓存读取单价（per token）。 */
	readonly cacheReadCostPerToken?: number;
	/** 缓存写入单价（per token）。 */
	readonly cacheWriteCostPerToken?: number;
	/** 长上下文阶梯价：输入超过阈值后整单切换的单价（per token）。 */
	readonly priceTiers?: readonly UpstreamModelPriceTier[];
	/** 是否支持工具调用。 */
	readonly supportsTools?: boolean;
	/** 是否支持推理/思考。 */
	readonly supportsReasoning?: boolean;
	/** 是否支持结构化输出。 */
	readonly supportsStructuredOutput?: boolean;
	/** 是否接受图片输入。 */
	readonly supportsVision?: boolean;
	/** 输入模态（text/image/audio/video）。 */
	readonly inputModalities?: readonly string[];
	/** 输出模态。 */
	readonly outputModalities?: readonly string[];
	/** 推理档位名称（low/medium/high/...）。 */
	readonly reasoningLevels?: readonly string[];
	/** 上游家族标识。 */
	readonly family?: string;
	/** 上游规范模型 ID（如 `zhipuai/glm-5.3`）。 */
	readonly canonicalId?: string;
	/** 上游发布日期（ISO 日期字符串）。 */
	readonly releaseDate?: string;
	/**
	 * 上游声明的对话线协议。
	 *
	 * 只有明确声明 `recommended_api` / `api` 的来源才填；请求侧据此选择
	 * chat-completions / messages / responses 端点，避免按模型名猜家族时把上游
	 * 新模型判成不支持。
	 */
	readonly protocol?: SubscriptionWireProtocol;
	/**
	 * 上游声明的峰时倍价规则，已经归一化成部署 `peak_pricing` 的形状。
	 *
	 * 目前只有 OpenCode Go 的 `cost.multipliers` 提供它；上游没写规则时保持缺省。
	 */
	readonly peakPricing?: PeakPricingConfig;
	/**
	 * 这条记录是否已经按上游口径判断过峰时规则。
	 *
	 * `peakPricing` 缺省有两种含义：「上游确认没有加价」和「这份缓存产生时还没有解析
	 * 这项字段」，二者对计费的影响相反。升级前落库的旧记录属于后者，如果当成前者，
	 * 部署后到缓存过期之间（最长 4 小时）会白白免掉 OpenCode 的峰时加价。所以计费侧
	 * 只认这里为 `true` 的记录，其余仍按部署配置兜底。
	 */
	readonly peakPricingEvaluated?: boolean;
	/**
	 * 上游声明的档位月度额度（美元），键是档位名（`go` / `go-plus` / `go-teams`）。
	 *
	 * 上游按「每个模型在自己的额度里能花多少钱」描述容量，所以这是模型级上限，
	 * 不是账号级上限：一个账号可能同时跑多个模型，各自的额度互不相干。
	 */
	readonly monthlyUsage?: Readonly<Record<string, number>>;
}

/** 上游目录声明的一条长上下文阶梯价（per token）。 */
export interface UpstreamModelPriceTier {
	/** 输入 token 超过该值时生效（严格大于）。 */
	readonly thresholdTokens: number;
	/** 该档输入单价（per token）。 */
	readonly inputCostPerToken?: number;
	/** 该档输出单价（per token）。 */
	readonly outputCostPerToken?: number;
	/** 该档缓存读取单价（per token）。 */
	readonly cacheReadCostPerToken?: number;
	/** 该档缓存写入单价（per token）。 */
	readonly cacheWriteCostPerToken?: number;
}

/** 来源级状态行使用的模型 ID：不指向具体模型。 */
export const UPSTREAM_SOURCE_STATUS_ID = "*";

/** 缓存行状态：拿到了 / 上游不提供 / 本次失败。 */
export type UpstreamModelMetaStatus = "ok" | "unsupported" | "error";

/** 一条持久化的上游元信息记录。 */
export interface UpstreamModelMetaRecord {
	/** 订阅来源。 */
	readonly source: SubscriptionSource;
	/** 上游模型 ID（`*` 为来源级状态行）。 */
	readonly modelId: string;
	/** 状态。 */
	readonly status: UpstreamModelMetaStatus;
	/** 上游展示名。 */
	readonly displayName?: string;
	/** 归一化字段；`error`/`unsupported` 时可能为空。 */
	readonly metadata?: UpstreamModelMetadata;
	/** 上游原始条目精简版（排查用）。 */
	readonly raw?: unknown;
	/** 失败原因（不含凭据）。 */
	readonly error?: string;
	/** 抓取时间。 */
	readonly fetchedAt: Date;
	/** 过期时间；过期后仍可作为 stale 值读取。 */
	readonly expiresAt: Date;
}

/** 解析器输出：上游模型 ID → 归一化元信息。 */
export type UpstreamModelMetadataMap = ReadonlyMap<string, UpstreamModelMetadata>;

/** 拉取元信息时可用的依赖。 */
export interface UpstreamSourceFetchContext {
	/** 选中账号（已排除禁用账号）。 */
	readonly account: SubscriptionAccount;
	/** fetch 实现；测试注入。 */
	readonly fetchImpl: typeof fetch;
	/** 单次请求超时（毫秒）。 */
	readonly timeoutMs: number;
}

/**
 * 一家上游的元信息适配器。
 *
 * `supported = false` 表示这家上游没有可用的模型元信息接口，服务只记一条 unsupported
 * 状态行并进入负缓存，不发起网络请求。
 */
export interface UpstreamSourceAdapter {
	/** 来源。 */
	readonly source: SubscriptionSource;
	/** 是否存在可用的元信息接口。 */
	readonly supported: boolean;
	/**
	 * 该来源的模型目录对峰时规则是否说了算。
	 *
	 * 置 true 表示「目录列出了倍率就是有峰时加价，没列出就是没有加价」，于是计费以目录为准，
	 * 部署上手写的 `peak_pricing` 只在目录从未抓成功时兜底。缺省表示目录不表态，一切照旧按
	 * 部署配置走——没有这项约定的来源不会被它悄悄改写计费规则。
	 */
	readonly peakPricingAuthority?: boolean;
	/** 该账号是否具备调用所需的凭据。 */
	hasCredential(account: SubscriptionAccount): boolean;
	/** 拉取原始条目；返回 `null` 表示这次拉不到但接口本身存在。 */
	list(context: UpstreamSourceFetchContext): Promise<readonly unknown[] | null>;
	/** 把原始条目解析成归一化元信息；必须容忍未知字段。 */
	parse(entries: readonly unknown[]): UpstreamModelMetadataMap;
}
