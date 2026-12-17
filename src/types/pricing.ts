/**
 * 单价形状：deployment 级自定义单价与峰谷定价配置。
 *
 * 这两个类型同时被费用计算、记账日志类型（`types/spend`、`types/spendInfo`）与配置
 * 校验引用。放在 cost 模块里时，`types` 只能反向 import `cost`，而 cost 又 import
 * `subscriptions` 与 `core`，叶子就不再是叶子。形状与计算分开：这里只有字段，
 * 峰时系数怎么算仍在 `cost/CostCalculator`。
 */

/**
 * GAP: PY `cost_calculator.py` 支持 deployment 级 `custom_cost_per_token`
 * 覆盖（litellm_params 上配置 input/output/cache_creation/cache_read 单价）。
 * TS 之前不支持，现在透传到 costPerToken 走优先级最高的定价路径。
 */
export interface CustomCostPerToken {
	/** 输入 token 单价（每 token） */
	readonly input_cost_per_token?: number;
	/** 输出 token 单价（每 token） */
	readonly output_cost_per_token?: number;
	/** cache write 单价（每 token），覆盖模型级 cacheCreationPerMillion */
	readonly cache_creation_input_token_cost?: number;
	/** cache read 单价（每 token），覆盖模型级 cacheReadPerMillion */
	readonly cache_read_input_token_cost?: number;
	/**
	 * 峰谷定价配置。放在这里是为了让已透传 customCostPerToken 的端点自动获得峰谷能力，
	 * 无需再为每个端点单独传参。
	 */
	readonly peak_pricing?: PeakPricingConfig;
	/**
	 * 这些单价不是部署配置的，而是上游模型元信息补的（配置缺价时）。
	 * `costPerToken` 用它标注每个字段的单价来源；写日志时由 `price_snapshot` 承载，
	 * 而不是直接把这个字段名清单落库。
	 */
	readonly upstream_priced_fields?: readonly string[];

	/**
	 * 上游目录里该模型的原始单价（per token）与抓取时间。
	 * 请求发生时一并冻结进 spend 日志：上游之后调价，历史行的「当时上游价」仍然可查。
	 */
	readonly upstream_catalog?: UpstreamPriceCatalog;
	/**
	 * 上游声明的长上下文阶梯价；仅当相应基础单价来自上游时才会填。
	 * 请求输入 token 超过阈值时整单改用这一档单价。
	 */
	readonly long_context_tiers?: readonly LongContextPriceTier[];
}

/** 上游目录价格快照（请求发生时冻结）。 */
export interface UpstreamPriceCatalog {
	/** 上游来源（如 `opencode-go`）。 */
	readonly source: string;
	/** 上游规范模型 ID。 */
	readonly upstream_model: string;
	/** 上游信息的抓取时间（ISO 字符串）。 */
	readonly fetched_at: string;
	/** per-token 单价；只包含上游真的给出的字段。 */
	readonly unit_prices: Readonly<Record<string, number>>;
}

/**
 * 模型峰谷定价配置（写在 deployment 的 model_info.peak_pricing 或 litellm_params.peak_pricing）。
 *
 * 基础价（input_cost_per_token 等）按“空闲时段”配置，峰时按 multiplier 上浮。
 * 对齐 DeepSeek 官方口径：高峰为北京时间周一至周五 9:00-12:00、14:00-18:00，
 * 其余时段（含周末与法定节假日）为空闲时段，空闲价为高峰价的一半。
 */
export interface PeakPricingConfig {
	/** IANA 时区，缺省 Asia/Shanghai */
	readonly timezone?: string;
	/** 峰时窗口；days 为 ISO 星期（1=周一 … 7=周日），start/end 为时区内 HH:mm，左闭右开 */
	readonly windows: ReadonlyArray<{ readonly days: number[]; readonly start: string; readonly end: string }>;
	/** 峰时相对基础价（空闲价）的倍数，例如 2 */
	readonly multiplier: number;
	/** 法定节假日（YYYY-MM-DD，按时区判定），全天按空闲价；缺省不排除 */
	readonly holidays?: readonly string[];
}

/**
 * 长上下文阶梯价（per token）。
 *
 * 上游在请求的输入 token 超过阈值后把整单单价切到更高的一档（Anthropic 的
 * 200K 档、OpenAI 的长上下文档），不是只对超出阈值的 token 加价。
 * 只会出现在从上游目录补位的字段上：部署显式配置的单价仍然优先。
 */
export interface LongContextPriceTier {
	/** 输入 token 超过该值时生效（严格大于）。 */
	readonly threshold_tokens: number;
	/** 该档输入单价（per token）。 */
	readonly input_cost_per_token?: number;
	/** 该档输出单价（per token）。 */
	readonly output_cost_per_token?: number;
	/** 该档缓存写入单价（per token）。 */
	readonly cache_creation_input_token_cost?: number;
	/** 该档缓存读取单价（per token）。 */
	readonly cache_read_input_token_cost?: number;
}
