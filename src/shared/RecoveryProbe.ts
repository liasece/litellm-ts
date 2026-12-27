/**
 * 恢复探针的共享约定 —— 冷却到期后用来验证目标是否真的恢复的那一个极小请求。
 *
 * 冷却到期只说明「时间到了」，不说明上游已经能干活。此前两条链路（deployment 与订阅账号）
 * 都是在冷却到期的那一刻直接把目标放回轮转，让下一个真实请求去试错：成功要一整轮完整
 * 请求（大 prompt、长上下文），失败则再赔一次跳转。恢复探针把这次试错换成一个几十字节的
 * 请求，且与真实请求并行，不占用调用方的等待时间。
 *
 * 探针只做一件事：确认「这个目标现在能不能返回 2xx」。因此它不携带真实会话上下文、
 * 不带工具、不带思考控制，也不追求内容正确性。
 */

/** 探针的提示词：一句话、不依赖上下文、不需要推理，最快吐出一个字符。 */
export const RECOVERY_PROBE_PROMPT = "Reply with the digit 1 and nothing else.";

/**
 * 探针的输出上限。
 *
 * 取 16 而不是 1：部分供应商把 `max_tokens=1` 判为非法参数，而真正被要求「只回一个数字」
 * 的模型通常一两个 token 就结束；上限只是兜底，不影响延迟。
 */
export const RECOVERY_PROBE_MAX_OUTPUT_TOKENS = 16;

/** 探针租期。到期允许后续请求重新发探针，不能据此认定上游已恢复。 */
export const DEFAULT_RECOVERY_PROBATION_MS = 30_000;

/** 单次探针的超时；超时按「未恢复」处理，不阻塞任何真实请求。 */
export const DEFAULT_RECOVERY_PROBE_TIMEOUT_MS = 8_000;

/** 待验证窗口的环境变量覆盖点；0 表示关闭这套机制（回到冷却到期即放行）。 */
export const RECOVERY_PROBATION_MS_ENV = "LITELLM_RECOVERY_PROBATION_MS";

/** 探针超时的环境变量覆盖点。 */
export const RECOVERY_PROBE_TIMEOUT_MS_ENV = "LITELLM_RECOVERY_PROBE_TIMEOUT_MS";

/**
 * 会改变模型思考行为的字段。
 *
 * 探针必须把这几项摘掉：有些模型不接受「关闭思考」（MiniMax-M3.1-Flash 会直接 400
 * `requires adaptive thinking`），而探针的目的只是验证连通性，不应该因为请求形状被拒
 * 而把目标误判成不健康。缺省不写这些字段时，各家供应商都会走自己的默认行为。
 */
const REASONING_CONTROL_KEYS = [
	"thinking",
	"reasoning",
	"reasoning_effort",
	"reasoningEffort",
	"enable_thinking",
	"include_reasoning",
	"thinking_budget",
	"thinkingBudget",
] as const;

/**
 * 去掉思考控制字段，返回适合探针的新对象；输入不被修改。
 * @template T - 入参对象类型
 * @param params - 部署参数或请求体
 */
export function stripReasoningControls<T extends Record<string, unknown>>(params: T): Record<string, unknown> {
	const result: Record<string, unknown> = { ...params };
	for (const key of REASONING_CONTROL_KEYS) {
		delete result[key];
	}
	return result;
}

/**
 * 判断上游的 400 是否在抱怨思考参数。
 *
 * 摘掉思考字段之后仍可能出现这类拒绝：供应商要求显式声明 `adaptive`，或者要求
 * `reasoning_effort` 不能是 `none`。这种失败说明的是「探针请求形状不合规」，不是
 * 「目标不可用」，所以调用方应当改一次请求形状重试，而不是直接判定目标不健康。
 * @param message - 上游错误文本
 */
export function isThinkingShapeRejection(message: string): boolean {
	const text = message.toLowerCase();
	if (!text.includes("thinking") && !text.includes("reasoning")) {
		return false;
	}
	return (
		text.includes("adaptive") ||
		text.includes("required") ||
		text.includes("not supported") ||
		text.includes("unsupported") ||
		text.includes("disabled") ||
		text.includes("none")
	);
}

/**
 * 解析毫秒级环境变量覆盖；非法或非正数回落到默认值，0 表示关闭。
 * @param raw - 环境变量原文
 * @param fallback - 默认值
 */
export function resolveProbeMs(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") {
		return fallback;
	}
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) {
		return fallback;
	}
	return Math.floor(parsed);
}

/** 单次探针超时不能为零，否则所有探针都会被立即中止。 */
export function recoveryProbeTimeoutMs(): number {
	return (
		resolveProbeMs(process.env[RECOVERY_PROBE_TIMEOUT_MS_ENV], DEFAULT_RECOVERY_PROBE_TIMEOUT_MS) || DEFAULT_RECOVERY_PROBE_TIMEOUT_MS
	);
}
