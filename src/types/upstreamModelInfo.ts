/**
 * 上游模型信息：进程级只读入口与形状。
 *
 * 服务实例由容器创建（要数据库与账号仓库），但模型信息合并、费用兜底和请求侧上限校验
 * 分散在 Router、ModelsEndpoint、bridge 等模块里。这里保留一个进程级引用：容器建好后
 * 注册，其他模块按需取用；未注册时（单元测试或只读工具）所有调用返回 undefined，
 * 行为与没有该功能时一致。
 *
 * 「部署 → 上游键」的解析也在这里，因为它只依赖静态的 Provider 名字表。放在
 * subscriptions 里会让 router 反向依赖订阅运行时；运行时自己再从这个入口取服务，
 * 服务实现仍然留在 subscriptions/native/upstream/service。
 */

import { SUBSCRIPTION_PROVIDERS } from "./providerName";

import type { SubscriptionSource } from "./subscriptionSource";

/**
 * 上游元信息的归一化形状。
 *
 * 定义本来在订阅运行时的解析器旁边；这里只声明入口需要的只读子集，运行时实现按
 * 结构类型仍然满足它，不必让叶子反向 import 运行时的具体记录。
 */
export interface UpstreamModelMetadata {
	/** 上游展示名。 */
	readonly displayName?: string;
	/** 上下文窗口（tokens）。 */
	readonly contextWindow?: number;
	/** 单次最大输出（tokens）。 */
	readonly maxOutputTokens?: number;
	/** 输入单价（per token）。 */
	readonly inputCostPerToken?: number;
	/** 输出单价（per token）。 */
	readonly outputCostPerToken?: number;
	/** 缓存读取单价（per token）。 */
	readonly cacheReadCostPerToken?: number;
	/** 缓存写入单价（per token）。 */
	readonly cacheWriteCostPerToken?: number;
	/** 长上下文阶梯价：输入超过阈值后整单切换的单价（per token）。 */
	readonly priceTiers?: readonly {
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
	}[];
	/** 是否支持工具调用。 */
	readonly supportsTools?: boolean;
	/** 是否支持推理/思考。 */
	readonly supportsReasoning?: boolean;
	/** 是否支持结构化输出。 */
	readonly supportsStructuredOutput?: boolean;
	/** 是否接受图片输入。 */
	readonly supportsVision?: boolean;
	/** 上游声明的入口协议；缺省时由适配器按模型名推断。 */
	readonly protocol?: "chat" | "messages" | "responses" | "gemini";
	/** 峰值加价规则。 */
	readonly peakPricing?: import("./pricing").PeakPricingConfig;
	/** 是否已判定过峰时规则（判定过才能区分「上游说不加价」与「还没抓」）。 */
	readonly peakPricingEvaluated?: boolean;
	/** 档位月度额度（美元）。 */
	readonly monthlyUsage?: Readonly<Record<string, number>>;
}

/** 入口读到的一条缓存记录。 */
export interface UpstreamRecord {
	/** 订阅来源。 */
	readonly source: SubscriptionSource;
	/** 上游模型 ID。 */
	readonly modelId: string;
	/** 状态。 */
	readonly status: string;
	/** 上游展示名。 */
	readonly displayName?: string;
	/** 归一化字段。 */
	readonly metadata?: UpstreamModelMetadata;
	/** 失败原因。 */
	readonly error?: string;
	/** 抓取时间。 */
	readonly fetchedAt: Date;
	/** 过期时间。 */
	readonly expiresAt: Date;
	/** 上游原始条目精简版（排查用）。 */
	readonly raw?: unknown;
}

export type { SubscriptionSource };

/** 一个部署对应的上游元信息键。 */
export interface UpstreamModelRef {
	/** 订阅来源（与缓存表的 source 列一致）。 */
	readonly source: SubscriptionSource;
	/** 上游模型 ID（与缓存表的 model_id 列一致）。 */
	readonly upstreamModel: string;
}

/** 部署里与上游键解析相关的字段。 */
export interface UpstreamModelParams {
	/** 上游模型名。 */
	readonly model: string;
	/** 显式 Provider 覆盖。 */
	readonly custom_llm_provider?: string | null;
}

/**
 * 按部署参数解析上游元信息键；非订阅部署返回 undefined。
 * @param model - 部署的上游模型名
 * @param customLlmProvider - 部署的 custom_llm_provider
 */
export function upstreamModelRefFor(model: string, customLlmProvider?: string | null): UpstreamModelRef | undefined {
	const explicit = typeof customLlmProvider === "string" ? customLlmProvider.trim().toLowerCase() : "";
	const candidate = explicit || (model.includes("/") ? model.split("/", 1)[0]?.toLowerCase() : undefined);
	if (typeof candidate !== "string" || !Object.hasOwn(SUBSCRIPTION_PROVIDERS, candidate)) {
		return undefined;
	}
	const provider = candidate as keyof typeof SUBSCRIPTION_PROVIDERS;
	const source = SUBSCRIPTION_PROVIDERS[provider].source as SubscriptionSource;
	const upstreamModel = model.toLowerCase().startsWith(provider + "/") ? model.slice(provider.length + 1) : model;
	return { source: source, upstreamModel: upstreamModel };
}

/**
 * 进程级入口需要的最小服务面。
 *
 * 只声明被别处用到的读取方法：容器注册真实服务，测试可以注册同形状的桩，
 * 不必构造带仓库与定时器的完整服务。
 */
export interface UpstreamModelInfoLookup {
	/** 取某个上游模型的缓存记录，含状态与抓取时间。 */
	get(source: SubscriptionSource, modelId: string): UpstreamRecord | undefined;
	/** 取某个上游模型的归一化元信息。 */
	metadata(source: SubscriptionSource, modelId: string): UpstreamModelMetadata | undefined;
	/** 取某个上游模型的缓存记录（含抓取时间）。 */
	record(source: SubscriptionSource, modelId: string): UpstreamRecord | undefined;
	/**
	 * 列出某来源缓存里已知的上游模型 ID（不含来源级状态行）。
	 *
	 * 目录侧用它把「上游实际返回、静态快照还没有」的模型补进来：静态快照随发布固化，
	 * 上游上的新模型只有这条路径能发现。
	 */
	models(source: SubscriptionSource): readonly string[];
}

let activeService: UpstreamModelInfoLookup | undefined;

/**
 * 注册服务实例；容器初始化时调用。
 * @param service - 服务实例
 */
export function registerUpstreamModelInfoService(service: UpstreamModelInfoLookup): void {
	activeService = service;
}

/** 注销服务实例（测试与进程收尾用）。 */
export function resetUpstreamModelInfoService(): void {
	activeService = undefined;
}

/** 取当前服务实例；未注册时 undefined。 */
export function getUpstreamModelInfoService(): UpstreamModelInfoLookup | undefined {
	return activeService;
}

/**
 * 取某个上游模型当前的归一化元信息（只读内存，不触发等待）。
 * @param source - 来源
 * @param modelId - 上游模型 ID
 */
export function upstreamMetadataFor(source: UpstreamModelRef["source"], modelId: string): UpstreamModelMetadata | undefined {
	return activeService?.metadata(source, modelId);
}

/**
 * 按上游键取元信息。
 * @param ref - 部署解析出的上游键
 */
export function upstreamMetadataForRef(ref: UpstreamModelRef | undefined): UpstreamModelMetadata | undefined {
	return ref === undefined ? undefined : upstreamMetadataFor(ref.source, ref.upstreamModel);
}

/** 上游价格与抓取时间的快照键（写 spend 日志用）。 */
export interface UpstreamModelSnapshot {
	/** 订阅来源。 */
	readonly source: SubscriptionSource;
	/** 上游模型 ID。 */
	readonly upstreamModel: string;
	/** 抓取时间（ISO 字符串）。 */
	readonly fetchedAt: string;
	/** 归一化元信息。 */
	readonly metadata: UpstreamModelMetadata;
}

/**
 * 按上游键取缓存快照（含抓取时间）。写费用日志时冻结价格用；
 * 未注册服务或没有命中时返回 undefined。
 * @param ref - 部署解析出的上游键
 */
export function upstreamSnapshotForRef(ref: UpstreamModelRef | undefined): UpstreamModelSnapshot | undefined {
	if (ref === undefined) {
		return undefined;
	}
	const record = activeService?.record(ref.source, ref.upstreamModel);
	if (record === undefined || record.metadata === undefined) {
		return undefined;
	}
	return {
		source: ref.source,
		upstreamModel: ref.upstreamModel,
		fetchedAt: record.fetchedAt.toISOString(),
		metadata: record.metadata,
	};
}

/**
 * 按部署取上游元信息键；非订阅部署返回 undefined。
 * @param deployment - 路由部署
 */
export function upstreamRefForDeployment(deployment: { readonly litellm_params: UpstreamModelParams }): UpstreamModelRef | undefined {
	const params = deployment.litellm_params;
	return upstreamModelRefFor(params.model, params.custom_llm_provider);
}

/**
 * 有上游目录权威的峰时规则时，由目录决定加价；否则退回部署配置。
 *
 * 目前只有 OpenCode Go 与 CommandCode 明确声明接管：目录说的就是它们的计费口径。
 * 这张名单是静态事实，放在叶子，Router 读它而不必 import 订阅运行时的适配器注册表。
 */
export const UPSTREAM_PEAK_PRICING_AUTHORITIES: readonly SubscriptionSource[] = ["opencode-go", "commandcode", "openkodo"];
