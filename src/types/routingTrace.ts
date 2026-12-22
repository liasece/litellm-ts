/**
 * 路由轨迹条目的形状，作为叶子类型存在。
 *
 * 生产方是 `router/ModelResolutionTrace` 的收集器，消费方是记账日志（`types/spend`
 * 的行字段）、在途登记与 Dashboard 的 Routing 展示。定义在 router 里会让记账类型反向
 * 依赖路由层；定义在记账里，路由又要 import 记账。放在叶子文件，两侧只依赖形状。
 *
 * 这里只有「一条轨迹长什么样」，采集与格式化仍分别在 router 与 spend。
 */

/** 单个逻辑模型位置的 alias 解析轨迹。 */
export interface ModelResolutionChainEntry {
	/** 在 fallback 链中的位置，首个为 0。 */
	readonly fallback_index: number;
	/** 请求里的逻辑模型名。 */
	readonly input_model: string;
	/** 展开后的模型名。 */
	readonly resolved_model: string;
	/** 完整展开路径。 */
	readonly resolution_path: readonly string[];
}

/** 触发一次跨模型 fallback 的错误摘要。 */
export interface RoutingTraceErrorInformation {
	/** Error class or name. */
	readonly error_type: string;
	/** Provider or HTTP error code, when available. */
	readonly error_code: string | number | null;
	/** Original error message. */
	readonly error_message: string;
	/** Provider whose failure triggered this fallback. */
	readonly provider?: string;
	/** Normalized provider failure class. */
	readonly error_kind?: string;
	/** Transport HTTP status if the upstream answered before the stream failed. */
	readonly upstream_status?: number;
	/** Provider-specific error code, preserved alongside the equivalent HTTP code. */
	readonly provider_error_code?: string;
	/** Provider-specific error type. */
	readonly provider_error_type?: string;
}

/** 请求从一个逻辑模型 fallback 到另一个逻辑模型的单跳决策。 */
export interface RoutingTraceEntry {
	/** 目标模型在 fallback_models 中的位置，首个 fallback 为 1。 */
	readonly fallback_index: number;
	/** Fallback 前的逻辑模型。 */
	readonly from_model: string;
	/** Fallback 配置中的目标模型（可能是 alias）。 */
	readonly to_model: string;
	/** Alias 展开后的目标模型。 */
	readonly to_resolved_model: string;
	/** 目标模型的完整 alias 展开路径。 */
	readonly resolution_path: readonly string[];
	/** 命中的 fallback 配置类型。 */
	readonly routing_type: "general_fallback" | "context_window_fallback" | "content_policy_fallback";
	/** 触发本跳 fallback 的规范原因。 */
	readonly reason: "no_available_deployment" | "rate_limit" | "context_window_exceeded" | "content_policy_violation" | "upstream_error";
	/** 本跳失败的实际 deployment。 */
	readonly attempted_deployment?: string;
	/** 触发本跳 fallback 的错误摘要。 */
	readonly error_information: RoutingTraceErrorInformation;
}
