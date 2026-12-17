/**
 * Codex 远端模型目录的公共构造。
 *
 * Codex 的 `/models` 目录不同于 OpenAI 的 `data` 列表：客户端用它决定模型选择器、
 * 思考档位、上下文与工具能力。这里集中 Codex 目录的字段推导，`/v1/models` 与
 * `/codex-api/v1/models` 共用同一份定义，避免两条入口对同一部署给出不同能力。
 */

import codexModelDefaults from "../data/codex_model_defaults.json";
import { isGeminiThinkingLevelModel } from "../protocol/shared/effort";
import type { Deployment } from "../types/router";

/** 网关认识的思考档位，从弱到强。 */
const REASONING_EFFORT_LADDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Gemini 3/4 对外声明的完整档位。
 *
 * `xhigh` 只有 Hydrogen 真收，`max` 一律收敛到该模型最强的一档；网关用收敛代替报错，
 * 所以对外可以照实声明，客户端也就不会在发请求之前把用户的选择砍掉。
 */
const GEMINI_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Rich model metadata consumed by Codex's remote `/models` catalog. */
export interface CodexModelInfo {
	/** 目录中的模型名；`/v1/models` 用路由模型名，Codex 入口用客户端默认 slug。 */
	slug: string;
	/** 客户端选择器与详情里显示的名字。 */
	display_name: string;
	/** 客户端说明；没有说明时为 null。 */
	description: string | null;
	/** 网关实际会接受的思考档位。 */
	supported_reasoning_levels: Array<{ effort: string; description: string }>;
	/** Codex 工具执行模式。 */
	shell_type: "unified_exec";
	/** `list` 出现在选择器里，`hide` 只允许按名字调用。 */
	visibility: "list" | "hide";
	/** 是否允许通过 API 调用。 */
	supported_in_api: boolean;
	/** 选择器排序键，数字越小越靠前。 */
	priority: number;
	/** 客户端可展示的额外速度档位。 */
	additional_speed_tiers: string[];
	/** 服务档位列表。 */
	service_tiers: Array<{ id: string; name: string; description: string }>;
	/** Codex 可用性提示；网关不提供。 */
	availability_nux: null;
	/** Codex 升级提示；网关不提供。 */
	upgrade: null;
	/** Codex 默认指令。 */
	base_instructions: string;
	/** 是否附带技能使用说明。 */
	include_skills_usage_instructions: boolean;
	/** 是否附带插件使用说明。 */
	include_plugin_usage_instructions: boolean;
	/** 是否附带应用使用说明。 */
	include_apps_usage_instructions: boolean;
	/** 是否接受 reasoning summary 参数。 */
	supports_reasoning_summary_parameter: boolean;
	/** 不主动指定 reasoning summary。 */
	default_reasoning_summary: "none";
	/** 是否支持 verbosity 参数。 */
	support_verbosity: boolean;
	/** 不主动指定 verbosity。 */
	default_verbosity: null;
	/** apply_patch 工具类型；无专用工具时为 null。 */
	apply_patch_tool_type: null;
	/** 网络搜索工具类型。 */
	web_search_tool_type: "text";
	/** 上下文超限后的截断策略。 */
	truncation_policy: { mode: "bytes"; limit: number };
	/** 是否支持并行工具调用。 */
	supports_parallel_tool_calls: boolean;
	/** 是否支持原图细节。 */
	supports_image_detail_original: boolean;
	/** 客户端可用的上下文窗口。 */
	context_window: number | null;
	/** 模型理论上下文上限。 */
	max_context_window: number | null;
	/** 有效上下文占理论上限的比例。 */
	effective_context_window_percent: number;
	/** 实验性工具名列表。 */
	experimental_supported_tools: string[];
	/** 接受的输入模态。 */
	input_modalities: Array<"text" | "image">;
	/** 是否支持网络搜索工具。 */
	supports_search_tool: boolean;
	/** 是否使用 Responses Lite 协议。 */
	use_responses_lite: boolean;
}

/**
 * 模型对外展示名：配置或价目表给了 display_name 就用它，否则用模型组名。
 *
 * 单独抽出来是因为它同时服务 Codex 目录条目和 Anthropic 协商列表，
 * 后者原先从目录里反查，目录改成按需构造后那条隐式依赖就断了。
 * @param enrichedGroup - 同组 enriched model_info
 * @param modelName - 模型组名
 */
export function codexDisplayName(enrichedGroup: Record<string, unknown>[], modelName: string): string {
	const value = enrichedGroup[0]?.["display_name"];
	return typeof value === "string" ? value : modelName;
}

/**
 * 模型对外声明的思考档位。
 *
 * 越接近部署配置的来源越可信：先看部署自己写的 `supported_reasoning_levels`，再看
 * Dashboard 里按档位分开的 `supports_<effort>_reasoning_effort` 开关，最后才按
 * `supports_reasoning` 推断。只有能力开关时按模型族推断：Gemini 3/4 把不认的档位
 * 收敛到最接近的一档而不是报错，所以完整声明；其它模型只声明通用的三档，因为它们的
 * 上游多半会直接拒绝更高的档位。部署强制指定的档位一并列出，网关自己强制的东西不
 * 可能不被支持。
 * @param dep - 部署；用上游模型名判断模型族
 * @param info - 该部署 enriched 后的 model_info
 */
export function codexSupportedReasoningLevels(
	dep: Deployment,
	info: Record<string, unknown>,
): Array<{ effort: string; description: string }> {
	const explicit = info["supported_reasoning_levels"];
	if (Array.isArray(explicit) && explicit.length > 0) {
		return explicit.flatMap((entry: unknown) => {
			if (typeof entry === "string") {
				return [{ effort: entry, description: entry }];
			}
			const row = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : undefined;
			const effort = row?.["effort"];
			if (typeof effort !== "string") {
				return [];
			}
			const description = row?.["description"];
			return [{ effort: effort, description: typeof description === "string" ? description : effort }];
		});
	}
	const flagged = REASONING_EFFORT_LADDER.filter((effort) => info[`supports_${effort}_reasoning_effort`] === true);
	if (flagged.length > 0) {
		return flagged.map((effort) => ({ effort: effort, description: effort }));
	}
	if (info["supports_reasoning"] !== true) {
		return [];
	}
	const model = typeof dep.litellm_params?.model === "string" ? dep.litellm_params.model : "";
	const levels: string[] = [...(isGeminiThinkingLevelModel(model) ? GEMINI_REASONING_LEVELS : ["low", "medium", "high"])];
	const forced = info["force_reasoning_effort"];
	if (typeof forced === "string" && !levels.includes(forced)) {
		levels.push(forced);
	}
	return levels.map((effort) => ({ effort: effort, description: effort }));
}

/**
 * 目录条目所需的路由元数据与展示字段。
 *
 * display_name/description/visibility/priority 可由调用方覆盖，默认保持 `/v1/models`
 * 的逻辑模型语义；`/codex-api/v1/models` 会用 Codex 默认模型的名字与顺序覆盖它们，
 * 但能力字段始终来自实际承接请求的部署，避免客户端按不存在的上下文或档位发请求。
 */
export interface BuildCodexModelInfoInput {
	/** 目录中的模型名。 */
	readonly slug: string;
	/** 客户端显示名。 */
	readonly displayName: string;
	/** 客户端说明。 */
	readonly description: string;
	/** 是否出现在客户端选择器里。 */
	readonly visibility: "list" | "hide";
	/** 排序键。 */
	readonly priority: number;
	/** 同组部署 enriched 后的 model_info。 */
	readonly enrichedGroup: Record<string, unknown>[];
	/** 对外声明的输入模态。 */
	readonly inputModalities: Array<"text" | "image">;
	/** 对外声明的思考档位。 */
	readonly reasoningLevels: Array<{ effort: string; description: string }>;
}

/**
 * @param input - 目录条目输入
 */
export function buildCodexModelInfo(input: BuildCodexModelInfoInput): CodexModelInfo {
	const { enrichedGroup, reasoningLevels } = input;
	const contextWindows = enrichedGroup
		.map((info) => info["max_input_tokens"])
		.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
	const contextWindow = contextWindows.length > 0 ? Math.max(...contextWindows) : null;
	const info = enrichedGroup[0] ?? {};
	const tiers = Array.isArray(info["service_tiers"]) ? info["service_tiers"] : [];
	const serviceTiers = tiers.flatMap((tier: unknown) => {
		if (typeof tier === "string") {
			return [{ id: tier, name: tier, description: "" }];
		}
		if (typeof tier !== "object" || tier === null || typeof (tier as Record<string, unknown>)["id"] !== "string") {
			return [];
		}
		const row = tier as Record<string, unknown>;
		return [
			{
				id: row["id"] as string,
				name: typeof row["name"] === "string" ? row["name"] : (row["id"] as string),
				description: typeof row["description"] === "string" ? row["description"] : "",
			},
		];
	});
	return {
		slug: input.slug,
		display_name: input.displayName,
		description: input.description,
		supported_reasoning_levels: reasoningLevels,
		shell_type: "unified_exec",
		visibility: input.visibility,
		supported_in_api: true,
		priority: input.priority,
		additional_speed_tiers: [],
		service_tiers: serviceTiers,
		availability_nux: null,
		upgrade: null,
		base_instructions: codexModelDefaults.base_instructions,
		include_skills_usage_instructions: false,
		include_plugin_usage_instructions: false,
		include_apps_usage_instructions: false,
		supports_reasoning_summary_parameter: false,
		default_reasoning_summary: "none",
		support_verbosity: false,
		default_verbosity: null,
		apply_patch_tool_type: null,
		web_search_tool_type: "text",
		truncation_policy: { mode: "bytes", limit: 10_000 },
		supports_parallel_tool_calls: enrichedGroup.some((info) => info["supports_parallel_function_calling"] === true),
		supports_image_detail_original: false,
		context_window: contextWindow,
		max_context_window: contextWindow,
		effective_context_window_percent: 95,
		experimental_supported_tools: [],
		input_modalities: input.inputModalities,
		supports_search_tool: false,
		use_responses_lite: false,
	};
}
