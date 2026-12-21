/**
 * 直连部署的输出上限限缩。
 *
 * `model_info.max_output_tokens` 是模型对下游承诺的输出预算。客户端常按上下文一半或
 * 代码里写死的值声明（例如 DSH 的 local profile 是 128000），超过模型声明的上限后
 * 上游会直接报 400，或把一整轮思考烧到超出预算。这里按模型声明的上限把请求里的
 * 输出预算字段改写为上限，改写记入 applied_features 与计数指标，让下游不因超限报错。
 *
 * 字段改写与订阅桥的上游目录限缩共用同一份实现（`clampOutputLimit`）。订阅部署已经
 * 在桥上按缓存的上游目录上限限缩，本模块只处理直连部署，避免两套口径叠加。
 */

import { logger } from "../core/utils/logger";
import { llmOutputLimitClampedTotal } from "../observability/MetricCatalog";
import { isSubscriptionProvider } from "../types/providerName";
import type { Deployment } from "../types/router";
import { noteAppliedFeature } from "./AppliedFeatures";
import { resolveDeploymentProvider } from "./RouterSpendInfo";

/** 各入站协议里表示「最大输出」的字段。 */
const OUTPUT_LIMIT_FIELDS = ["max_output_tokens", "max_completion_tokens", "max_tokens", "maxOutputTokens"] as const;

/** 一次被改写的字段。 */
export interface OutputLimitRewrite {
	/** 字段路径；嵌套字段用点号连接。 */
	readonly path: string;
	/** 改写前的值。 */
	readonly before: number;
	/** 改写后的值；`disabled` 表示思考预算小到放不下，整块思考被关掉。 */
	readonly after: number | "disabled";
}

/** 限缩结果。 */
export interface OutputLimitClamp {
	/** 限缩后的请求体；调用方应改用它发往上游，入参保持原样。 */
	readonly body: Record<string, unknown>;
	/** 所依据的输出上限。 */
	readonly limit: number;
	/** 逐字段的改写记录，供日志与测试核对。 */
	readonly rewrites: readonly OutputLimitRewrite[];
}

/**
 * 非空字符串/数字等被 JSON 解码成数组以外的记录。
 * @param value - 待判断的值
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 数字字段读取：兼容 JSON 中写成了数字字符串的请求。
 * @param value - 待读取的字段值
 */
function asNumber(value: unknown): number | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/**
 * 把请求里超过 `limit` 的输出预算字段改写为 `limit`。
 * @param body - 入站或已转换完成的请求体；不会被原地修改
 * @param limit - 输出上限；非正数、非数字或非有限值视为未配置
 * @returns 发生改写时的结果；没有上限、没有声明输出上限或都没超限时 undefined
 */
export function clampOutputLimit(body: Record<string, unknown>, limit: unknown): OutputLimitClamp | undefined {
	if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
		return undefined;
	}
	const upper = Math.floor(limit);
	const rewrites: OutputLimitRewrite[] = [];
	let clamped: Record<string, unknown> | undefined;
	// 首次改写时才复制请求体：没超限的请求保持原对象，调用方比较引用即可判断有没有动过。
	const rewrite = (path: string, before: number, write: (target: Record<string, unknown>) => void): void => {
		clamped ??= { ...body };
		write(clamped);
		rewrites.push({ path: path, before: before, after: upper });
	};

	for (const key of OUTPUT_LIMIT_FIELDS) {
		const value = asNumber(body[key]);
		if (value === undefined) {
			continue;
		}
		if (value > upper) {
			rewrite(key, value, (target) => {
				target[key] = upper;
			});
		}
	}
	// Gemini 入站把输出上限写在 generationConfig.maxOutputTokens。
	const generationConfig = isRecord(body["generationConfig"]) ? body["generationConfig"] : undefined;
	const gemini = asNumber(generationConfig?.["maxOutputTokens"]);
	if (gemini !== undefined && gemini > upper) {
		rewrite("generationConfig.maxOutputTokens", gemini, (target) => {
			target["generationConfig"] = { ...generationConfig, maxOutputTokens: upper };
		});
	}
	if (clamped === undefined) {
		return undefined;
	}
	// Messages 协议要求 thinking.budget_tokens 小于 max_tokens；只压 max_tokens 会把请求
	// 从「超输出上限」换成「预算大于上限」，上游照样 400，所以预算跟着压。
	if (rewrites.some((item) => item.path === "max_tokens")) {
		rescaleThinkingBudget(clamped, upper, rewrites);
	}
	return { body: clamped, limit: upper, rewrites: rewrites };
}

/**
 * 把不再小于 `max_tokens` 的思考预算压到上限以下。
 * @param body - 已复制并改写过的请求体；原地改写 thinking 块
 * @param limit - 输出上限，即改写后的 `max_tokens`
 * @param rewrites - 改写记录，追加预算调整
 */
function rescaleThinkingBudget(body: Record<string, unknown>, limit: number, rewrites: OutputLimitRewrite[]): void {
	const thinking = isRecord(body["thinking"]) ? body["thinking"] : undefined;
	const budget = asNumber(thinking?.["budget_tokens"]);
	if (thinking === undefined || budget === undefined || budget < limit) {
		return;
	}
	// Anthropic 的最小预算是 1024；上限连最小预算都放不下时，开启思考本身就没有合法形态。
	if (limit <= 1024) {
		const { budget_tokens: _removed, ...rest } = thinking;
		body["thinking"] = { ...rest, type: "disabled" };
		rewrites.push({ path: "thinking.budget_tokens", before: budget, after: "disabled" });
		return;
	}
	const adjusted = Math.max(1024, limit - 1024);
	body["thinking"] = { ...thinking, budget_tokens: adjusted };
	rewrites.push({ path: "thinking.budget_tokens", before: budget, after: adjusted });
}

/** 限缩日志的去重窗口（毫秒）。 */
const OUTPUT_LIMIT_CLAMP_LOG_INTERVAL_MS = 60_000;

/** 去重键 -> 上次记录时刻；只保留最近一批键，避免长期运行时无界增长。 */
const outputLimitClampLogAt = new Map<string, number>();

/**
 * 判断这次直连限缩要不要写日志。
 *
 * 客户端把自己的上限写死在代码里时，同一个改写会跟着它的每一次请求出现；每次都写 warn
 * 会把日志淹掉，而限缩次数已经由 `litellm_llm_output_limit_clamped_total` 计数，所以
 * 这里按「provider + 上游模型 + 改写形态」一分钟只记一条。
 * @param key - 去重键
 * @param nowMs - 当前时刻，供测试注入
 */
function shouldLogOutputLimitClamp(key: string, nowMs: number = Date.now()): boolean {
	const last = outputLimitClampLogAt.get(key);
	if (last !== undefined && nowMs - last < OUTPUT_LIMIT_CLAMP_LOG_INTERVAL_MS) {
		return false;
	}
	if (outputLimitClampLogAt.size >= 256 && !outputLimitClampLogAt.has(key)) {
		outputLimitClampLogAt.clear();
	}
	outputLimitClampLogAt.set(key, nowMs);
	return true;
}

/**
 * 把直连部署的请求体按该模型声明的输出上限限缩，并记录能力标记、指标与限频日志。
 *
 * 订阅部署不走这里：它们在桥上按运行时上游目录的上限限缩，本模块不能替它们决定。
 * @template T - 请求体类型
 * @param body - 发往上游前的请求体
 * @param deployment - 实际执行的 deployment
 * @returns 限缩后的请求体；没有限缩时原样返回
 */
export function clampDeploymentOutputLimit<T>(body: T, deployment: Deployment): T {
	if (!isRecord(body)) {
		return body;
	}
	if (isSubscriptionProvider(resolveDeploymentProvider(deployment))) {
		return body;
	}
	const clamped = clampOutputLimit(body, deployment.model_info?.max_output_tokens);
	if (clamped === undefined) {
		return body;
	}
	const provider = resolveDeploymentProvider(deployment);
	llmOutputLimitClampedTotal.inc({ provider: provider });
	const rewrites = clamped.rewrites.map((item) => `${item.path}: ${item.before} → ${item.after}`).join(", ");
	// 这次改写是请求被处理的方式之一，要进 Logs 的 Feature 列：同一请求内只留一条。
	noteAppliedFeature({ id: "output_limit:clamped", detail: rewrites });
	if (shouldLogOutputLimitClamp(`${provider}|${deployment.litellm_params.model}|${rewrites}`)) {
		logger.warn("请求输出上限超过模型上限，已按模型上限限缩", {
			provider: provider,
			model: deployment.litellm_params.model,
			limit: clamped.limit,
			rewrites: rewrites,
		});
	}
	return clamped.body as T;
}
