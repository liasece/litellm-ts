import { t, type Message } from "@/features/platform/i18n/Locale";

/**
 * `/router/settings` 的字段名是稳定的协议键；界面文案不能把后端返回的英文直接当
 * 词典键（中文模式没有运行时英文 fallback）。按字段名显式映射，未知字段仍保留服务端原文。
 */
const ROUTER_FIELD_LABELS: Readonly<Record<string, Message>> = {
	routing_strategy: "Routing Strategy",
	routing_strategy_args: "Routing Strategy Args",
	num_retries: "Number of Retries",
	timeout: "Timeout",
	stream_timeout: "Stream Timeout",
	max_fallbacks: "Max Fallbacks",
	fallbacks: "Fallbacks",
	context_window_fallbacks: "Context Window Fallbacks",
	content_policy_fallbacks: "Content Policy Fallbacks",
	allowed_fails: "Allowed Fails",
	cooldown_time: "Cooldown Time",
	retry_after: "Retry After",
	retry_policy: "Retry Policy",
	model_group_alias: "Model Group Alias",
	enable_pre_call_checks: "Enable Pre-call Checks",
	default_litellm_params: "Default LiteLLM Params",
	set_verbose: "Verbose Logging",
	default_max_parallel_requests: "Max Parallel Requests",
	search_tools: "Search tools",
	enable_tag_filtering: "Enable Tag Filtering",
	tag_filtering_match_any: "Tag Filtering Match Any",
	disable_cooldowns: "Disable Cooldowns",
};

const ROUTER_FIELD_DESCRIPTIONS: Readonly<Record<string, Message>> = {
	routing_strategy: "Routing strategy to use for load balancing across deployments",
	routing_strategy_args: "Arguments to pass to the routing strategy (e.g., ttl, lowest_latency_buffer for latency-based-routing)",
	num_retries: "Number of retries for failed requests",
	timeout: "Timeout for requests in seconds",
	stream_timeout: "Timeout for streaming requests in seconds",
	max_fallbacks: "Maximum number of fallbacks to try before exiting the call",
	fallbacks: "List of fallback model mappings (targets, optionally with recurse flag)",
	context_window_fallbacks: "List of fallback models for context window errors",
	content_policy_fallbacks: "List of fallback models for content policy errors",
	allowed_fails: "Number of times a deployment can fail before being added to cooldown",
	cooldown_time: "Time in seconds to cooldown a deployment after failure",
	retry_after: "Minimum time to wait before retrying a failed request in seconds",
	retry_policy: "Custom retry policy for different exception types",
	model_group_alias: "Aliases for model groups",
	enable_pre_call_checks: "Enable pre-call checks before routing requests",
	default_litellm_params: "Default parameters for Router.chat.completion.create",
	set_verbose: "Enable verbose logging for router",
	default_max_parallel_requests: "Default maximum parallel requests across all deployments",
	enable_tag_filtering: "Enable tag-based routing to route requests based on tags",
	tag_filtering_match_any: "Match any tag instead of all tags for tag-based routing",
	disable_cooldowns: "Disable cooldown mechanism for failed deployments",
	search_tools: "Search tools available to web search requests",
};

const ROUTER_STRATEGY_DESCRIPTIONS: Readonly<Record<string, Message>> = {
	"simple-shuffle": "Randomly picks a deployment from the list. Simple and fast.",
	"least-busy": "Routes to the deployment with the lowest number of ongoing requests.",
	"latency-based-routing": "Routes to the deployment with the lowest latency over a sliding window.",
	"cost-based-routing": "Routes to the deployment with the lowest cost per token.",
	"usage-based-routing": "Routes to the deployment with the lowest TPM (Tokens Per Minute) usage. (deprecated)",
	"usage-based-routing-v2": "Improved version of usage-based routing with better tracking.",
};

/** `/config/list` 的 General 配置字段；同样的字段名映射，未知字段保留原文。 */
const CONFIG_FIELD_LABELS: Readonly<Record<string, Message>> = {
	max_parallel_requests: "max_parallel_requests",
	global_max_parallel_requests: "global_max_parallel_requests",
	max_request_size_mb: "max_request_size_mb",
	max_response_size_mb: "max_response_size_mb",
	pass_through_endpoints: "pass_through_endpoints",
	store_model_in_db: "store_model_in_db",
	store_prompts_in_spend_logs: "store_prompts_in_spend_logs",
	store_upstream_logs_in_spend_logs: "store_upstream_logs_in_spend_logs",
	maximum_spend_logs_retention_period: "maximum_spend_logs_retention_period",
	websearch_override_target_model: "websearch_override_target_model",
	mcp_internal_ip_ranges: "mcp_internal_ip_ranges",
	mcp_trusted_proxy_ranges: "mcp_trusted_proxy_ranges",
	always_include_stream_usage: "always_include_stream_usage",
	forward_client_headers_to_llm_api: "forward_client_headers_to_llm_api",
	mcp_required_fields: "mcp_required_fields",
};

const CONFIG_FIELD_DESCRIPTIONS: Readonly<Record<string, Message>> = {
	max_parallel_requests: "maximum parallel requests for each api key",
	global_max_parallel_requests: "global max parallel requests to allow for a proxy instance.",
	max_request_size_mb: "max request size in MB, if a request is larger than this size it will be rejected",
	max_response_size_mb: "max response size in MB, if a response is larger than this size it will be rejected",
	pass_through_endpoints: "list of pass-through endpoints",
	store_model_in_db: "store model definitions in the database",
	store_prompts_in_spend_logs: "store prompt text in spend logs",
	store_upstream_logs_in_spend_logs: "store provider upstream request and response details in spend logs",
	maximum_spend_logs_retention_period: "retention period for spend logs (e.g. '30d')",
	websearch_override_target_model: "target model used for Anthropic requests with only a forced web_search tool",
	mcp_internal_ip_ranges: "internal IP ranges allowed to call MCP servers",
	mcp_trusted_proxy_ranges: "trusted proxy IP ranges for MCP",
	always_include_stream_usage: "always include usage in streaming responses",
	forward_client_headers_to_llm_api: "forward client headers to the upstream LLM API",
	mcp_required_fields: "required fields for MCP server configurations",
};

function translated(messages: Readonly<Record<string, Message>>, key: string, fallback: string): string {
	const message = messages[key];
	return message ? t(message) : fallback;
}

export function routerFieldLabel(fieldName: string, fallback: string): string {
	return translated(ROUTER_FIELD_LABELS, fieldName, fallback);
}

export function routerFieldDescription(fieldName: string, fallback: string): string {
	return translated(ROUTER_FIELD_DESCRIPTIONS, fieldName, fallback);
}

/** 策略标识保留协议值；展示名由词典翻译，未知策略继续显示原始值。 */
const ROUTER_STRATEGY_LABELS: Readonly<Record<string, Message>> = {
	"simple-shuffle": "simple-shuffle",
	"least-busy": "least-busy",
	"latency-based-routing": "latency-based-routing",
	"cost-based-routing": "cost-based-routing",
	"usage-based-routing": "usage-based-routing",
	"usage-based-routing-v2": "usage-based-routing-v2",
};

export function routingStrategyLabel(strategy: string, fallback: string): string {
	return translated(ROUTER_STRATEGY_LABELS, strategy, fallback);
}

export function routingStrategyDescription(strategy: string, fallback: string): string {
	return translated(ROUTER_STRATEGY_DESCRIPTIONS, strategy, fallback);
}

export function configFieldLabel(fieldName: string, fallback: string): string {
	return translated(CONFIG_FIELD_LABELS, fieldName, fallback);
}

export function configFieldDescription(fieldName: string, fallback: string): string {
	return translated(CONFIG_FIELD_DESCRIPTIONS, fieldName, fallback);
}
