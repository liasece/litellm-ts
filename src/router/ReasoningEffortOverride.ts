import type { Deployment } from "../types/router";
import { noteAppliedFeature } from "./AppliedFeatures";

/** Model-level default effort; used only when the caller request sets no effort. */
export const REASONING_EFFORT_OVERRIDE_FIELD = "override_reasoning_effort";
/** Model-level forced effort; replaces the caller's effort whether or not it is set. */
export const FORCE_REASONING_EFFORT_FIELD = "force_reasoning_effort";
/**
 * Model-level effort used in place of an explicit "turn thinking off" request.
 *
 * Some models cannot disable thinking at all: an off request is either rejected
 * upstream or silently ignored. When this is configured, the gateway rewrites the
 * off markers (effort none/off, thinking disabled) to this effort instead.
 */
export const DISABLED_REASONING_EFFORT_FIELD = "disabled_reasoning_effort";

export const REASONING_EFFORT_OVERRIDE_VALUES = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Accepted deployment override values; individual protocols may reject a subset. */
export type ReasoningEffortOverride = (typeof REASONING_EFFORT_OVERRIDE_VALUES)[number];
/** Outbound wire protocol that determines where reasoning effort is written. */
export type ReasoningEffortProtocol = "chat" | "responses" | "anthropic";

const REASONING_EFFORT_OVERRIDE_VALUE_SET = new Set<string>(REASONING_EFFORT_OVERRIDE_VALUES);

/** Effort spellings that mean "do not think"; some upstreams cannot honor them. */
const DISABLED_EFFORT_VALUES = new Set(["none", "off"]);

function isDisabledEffort(value: string): boolean {
	return DISABLED_EFFORT_VALUES.has(value.trim().toLowerCase());
}

/**
 * `thinking` shapes that explicitly turn thinking off.
 * @param thinking - Caller or outbound thinking block.
 */
function isDisabledThinking(thinking: Record<string, unknown>): boolean {
	const type = thinking["type"];
	if (typeof type !== "string") {
		return false;
	}
	const normalized = type.toLowerCase();
	return normalized === "disabled" || normalized === "none";
}

/**
 * Read and validate one deployment-level reasoning effort setting.
 * The fields live in model_info so they never leak into provider request bodies
 * unless an outbound protocol adapter explicitly applies them.
 * @param deployment - Deployment whose model_info contains the optional setting.
 * @param field - model_info key holding the setting.
 * @throws {Error} If the configured value is not one of the accepted values.
 */
function readReasoningEffort(deployment: Deployment, field: string): ReasoningEffortOverride | undefined {
	const rawValue = (deployment.model_info as Record<string, unknown> | undefined)?.[field];
	if (rawValue === undefined || rawValue === null || rawValue === "") {
		return undefined;
	}
	if (typeof rawValue !== "string" || !REASONING_EFFORT_OVERRIDE_VALUE_SET.has(rawValue)) {
		throw new Error(`${field} must be one of: ${REASONING_EFFORT_OVERRIDE_VALUES.join(", ")}`);
	}
	return rawValue as ReasoningEffortOverride;
}

/**
 * Read the default reasoning effort applied when the caller request carries none.
 * @param deployment - Deployment whose model_info contains the optional default.
 * @throws {Error} If the configured default is not one of the accepted values.
 */
export function getReasoningEffortOverride(deployment: Deployment): ReasoningEffortOverride | undefined {
	return readReasoningEffort(deployment, REASONING_EFFORT_OVERRIDE_FIELD);
}

/**
 * Read the forced reasoning effort applied regardless of the caller request.
 * @param deployment - Deployment whose model_info contains the optional forced value.
 * @throws {Error} If the configured forced value is not one of the accepted values.
 */
export function getForcedReasoningEffort(deployment: Deployment): ReasoningEffortOverride | undefined {
	return readReasoningEffort(deployment, FORCE_REASONING_EFFORT_FIELD);
}

/**
 * Read the effort used when the caller explicitly asks to turn thinking off.
 * @param deployment - Deployment whose model_info contains the optional replacement.
 * @throws {Error} If the configured value is not one of the accepted values.
 */
export function getDisabledReasoningEffort(deployment: Deployment): ReasoningEffortOverride | undefined {
	return readReasoningEffort(deployment, DISABLED_REASONING_EFFORT_FIELD);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Effort fields on the caller request that can spell an explicit "do not think".
 * @param request - Caller-level request params.
 */
function requestEffortValues(request: Record<string, unknown>): unknown[] {
	const reasoning = request["reasoning"];
	const outputConfig = request["output_config"];
	return [
		request["reasoning_effort"],
		isRecord(reasoning) ? reasoning["effort"] : undefined,
		isRecord(outputConfig) ? outputConfig["effort"] : undefined,
	];
}

/**
 * Whether the caller explicitly asked for no thinking at all.
 *
 * Effort spellings `none` / `off` and a disabled thinking block all mean the
 * same thing to the caller; deployments whose upstream cannot honor it can
 * replace it with a concrete effort instead. A disabled thinking block next to
 * a real effort is mixed input: the caller did state a depth, so it is kept.
 * @param request - Caller-level request params (before deployment params are merged).
 */
function requestDisablesReasoningEffort(request: Record<string, unknown>): boolean {
	const efforts = requestEffortValues(request).filter((value): value is string => typeof value === "string" && value.trim().length > 0);
	if (efforts.some((value) => isDisabledEffort(value))) {
		return true;
	}
	if (efforts.length > 0) {
		return false;
	}
	const thinking = request["thinking"];
	return isRecord(thinking) && isDisabledThinking(thinking);
}

/**
 * Drop a thinking block that only says "disabled".
 *
 * It is removed rather than rewritten because enabling thinking needs a budget
 * that this layer does not own; without the block the provider adapters map the
 * effort we write into their own thinking shape.
 * @param body - Outbound request body.
 */
function withoutDisabledThinking(body: Record<string, unknown>): Record<string, unknown> {
	const thinking = body["thinking"];
	if (!isRecord(thinking) || !isDisabledThinking(thinking)) {
		return body;
	}
	const rest = { ...body };
	delete rest["thinking"];
	return rest;
}

/**
 * Whether the caller already decided how deeply the model should think.
 * Explicit effort values, Anthropic `output_config.effort` and structured
 * thinking budgets all count: the default setting must not overwrite a
 * caller that already made this decision.
 * @param request - Caller-level request params (before deployment params are merged).
 */
function requestChoosesReasoningEffort(request: Record<string, unknown>): boolean {
	if (isNonEmptyString(request["reasoning_effort"])) {
		return true;
	}
	const reasoning = request["reasoning"];
	if (isRecord(reasoning) && isNonEmptyString(reasoning["effort"])) {
		return true;
	}
	const outputConfig = request["output_config"];
	if (isRecord(outputConfig) && isNonEmptyString(outputConfig["effort"])) {
		return true;
	}
	const thinking = request["thinking"];
	return isRecord(thinking) && (isNonEmptyString(thinking["type"]) || typeof thinking["budget_tokens"] === "number");
}

/**
 * Validate protocol-specific restrictions that can be inferred from model configuration.
 * @param deployment - Deployment supplying the settings and provider/model identity.
 * @throws {Error} If a setting is invalid or minimal is configured for an Anthropic model.
 */
export function validateReasoningEffortOverride(deployment: Deployment): void {
	const provider = deployment.litellm_params.custom_llm_provider?.toLowerCase();
	const model = deployment.litellm_params.model.toLowerCase();
	for (const field of [FORCE_REASONING_EFFORT_FIELD, REASONING_EFFORT_OVERRIDE_FIELD, DISABLED_REASONING_EFFORT_FIELD]) {
		if (readReasoningEffort(deployment, field) !== "minimal") {
			continue;
		}
		if (provider === "anthropic" || model.startsWith("anthropic/") || model.includes("claude")) {
			throw new Error(`Anthropic reasoning effort override does not support minimal (${field})`);
		}
	}
}

/**
 * Apply the configured effort at the final protocol boundary while preserving
 * sibling protocol settings such as Responses reasoning summaries and
 * Anthropic output schemas.
 *
 * The forced setting always replaces the caller's effort. An explicit
 * "turn thinking off" request is replaced by the disabled setting when one is
 * configured, because some upstreams cannot honor it. The default setting only
 * fills requests that carry no effort choice of their own, so a caller that
 * already picked a depth keeps it.
 *
 * Priority is forced > disabled replacement > default.
 * @param body - Outbound request body; sibling protocol settings are preserved.
 * @param deployment - Deployment supplying the optional reasoning effort settings.
 * @param protocol - Protocol used by the outbound provider request.
 * @param request - Caller-level request params used to detect an explicit caller choice.
 * Chat callers merge deployment params into the outbound body, so `body` alone
 * cannot distinguish a caller choice from static deployment configuration.
 * @throws {Error} If a setting is invalid or minimal is requested for Anthropic.
 */
export function applyReasoningEffortOverride(
	body: Record<string, unknown>,
	deployment: Deployment,
	protocol: ReasoningEffortProtocol,
	request: Record<string, unknown> = body,
): Record<string, unknown> {
	const forced = getForcedReasoningEffort(deployment);
	const disabledReplacement = requestDisablesReasoningEffort(request) ? getDisabledReasoningEffort(deployment) : undefined;
	const effort =
		forced ?? disabledReplacement ?? (requestChoosesReasoningEffort(request) ? undefined : getReasoningEffortOverride(deployment));
	if (effort === undefined) {
		return body;
	}
	// 改写发生在发往上游前的唯一出口，日志里没有别的痕迹：在这里记账，被拒绝的请求
	// （例如 Anthropic 不支持 minimal）也已经说明这次能力生效过。
	noteAppliedFeature({
		id:
			forced !== undefined
				? "reasoning_effort:forced"
				: disabledReplacement !== undefined
					? "reasoning_effort:disabled"
					: "reasoning_effort:default",
		detail: effort,
	});

	// 关闭思考的标记可能同时存在于 effort 与 thinking 两处；被替换后必须一起清掉，
	// 否则上游仍会看到 none/disabled，覆写等于没做。
	const cleaned = disabledReplacement === undefined ? body : withoutDisabledThinking(body);

	if (protocol === "responses") {
		const reasoning = isRecord(cleaned["reasoning"]) ? cleaned["reasoning"] : {};
		return { ...cleaned, reasoning: { ...reasoning, effort: effort } };
	}

	if (protocol === "anthropic") {
		if (effort === "minimal") {
			throw new Error("Anthropic reasoning effort override does not support minimal");
		}
		const outputConfig = isRecord(cleaned["output_config"]) ? cleaned["output_config"] : {};
		return { ...cleaned, output_config: { ...outputConfig, effort: effort } };
	}

	const chatReasoning = isRecord(cleaned["reasoning"]) ? cleaned["reasoning"] : undefined;
	return {
		...cleaned,
		reasoning_effort: effort,
		...(chatReasoning ? { reasoning: { ...chatReasoning, effort: effort } } : {}),
	};
}
