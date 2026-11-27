/**
 * OpenCode Go 的模型 → 上游协议判定。
 *
 * 上游 `GET /models` 的每个条目自带 `recommended_api`（`chat-completions` /
 * `messages` / `responses` / `interactions` …）与 `api` 表，这是权威路由：它跟着
 * 上游目录更新，不需要本仓库跟着改代码。早期实现只按模型名前缀猜家族，上游新上架
 * 的 free / contributor 模型（`hungerg-free`、`beam-free`、`iceman-contributor-free`
 * 这类没有已知前缀的条目）会被判成「不支持该模型」，整条部署随即冷却。
 *
 * 名称前缀只作为元信息缺失时的兜底（冷启动、目录刷新失败、老记录）保留。
 */

import type { SubscriptionWireProtocol } from "./types";

/**
 * 上游 `api` / `recommended_api` 的键 → 本网关的线协议。
 *
 * 未列出的协议（`interactions`、`systemone`、`generate-content` 等）不是本适配器
 * 能承接的对话协议，映射结果为 undefined，由调用方按「不支持」处理。
 */
const WIRE_BY_UPSTREAM_API: Readonly<Record<string, SubscriptionWireProtocol>> = Object.freeze({
	"chat-completions": "chat",
	messages: "messages",
	responses: "responses",
});

/** 同一模型声明多个 `api` 时的优先级：越专用的协议越靠前。 */
const UPSTREAM_API_PRIORITY: readonly string[] = Object.freeze(["responses", "messages", "chat-completions"]);

/**
 * 家族前缀 → 上游协议。
 *
 * 与插件内置兼容表一致（最长前缀优先）；只在拿不到上游元信息时使用，不能作为
 * 唯一依据——上游新增没有已知前缀的模型时，这张表必然落后。
 */
export const OPENCODE_ROUTE_PREFIXES: ReadonlyArray<readonly [string, SubscriptionWireProtocol]> = Object.freeze([
	["muse-spark", "responses"],
	["deepseek", "chat"],
	["minimax", "messages"],
	["longcat", "chat"],
	["grok", "responses"],
	["gpt", "responses"],
	["kimi", "chat"],
	["qwen", "messages"],
	["glm", "chat"],
	["mimo", "chat"],
	["hy", "chat"],
] as const);

/**
 * 读一个上游 API 名称对应的线协议。
 * @param name - `api` 键或 `recommended_api` 值
 * @returns 线协议；非对话协议返回 undefined
 */
export function openCodeWireProtocolOfApi(name: string): SubscriptionWireProtocol | undefined {
	return WIRE_BY_UPSTREAM_API[name.trim().toLowerCase()];
}

/**
 * 从上游模型条目里读出声明的线协议。
 *
 * `recommended_api` 优先；缺失时看 `api` 表里是否含可承接的协议，多协议条目按
 * responses → messages → chat-completions 取值，保证同一份目录每次判定一致。
 * @param entry - 上游 `/models` 的单个条目
 * @returns 线协议；条目没有声明可承接协议时为 undefined
 */
export function openCodeWireProtocol(entry: unknown): SubscriptionWireProtocol | undefined {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		return undefined;
	}
	const record = entry as Record<string, unknown>;
	const recommended = record["recommended_api"];
	if (typeof recommended === "string") {
		const mapped = openCodeWireProtocolOfApi(recommended);
		if (mapped !== undefined) {
			return mapped;
		}
	}
	const api = record["api"];
	if (typeof api !== "object" || api === null || Array.isArray(api)) {
		return undefined;
	}
	const declared = api as Record<string, unknown>;
	for (const key of UPSTREAM_API_PRIORITY) {
		if (Object.prototype.hasOwnProperty.call(declared, key)) {
			const mapped = openCodeWireProtocolOfApi(key);
			if (mapped !== undefined) {
				return mapped;
			}
		}
	}
	return undefined;
}

/**
 * 按模型家族前缀选择线协议，作为上游元信息缺失时的兜底。
 * @param model - 上游模型 ID（不含 provider 前缀）
 * @returns 线协议；未知家族返回 undefined
 */
export function openCodeRouteByFamily(model: string): SubscriptionWireProtocol | undefined {
	const name = model.trim().toLowerCase();
	let matched: SubscriptionWireProtocol | undefined;
	let matchedLength = 0;
	for (const [prefix, protocol] of OPENCODE_ROUTE_PREFIXES) {
		if (name.startsWith(prefix) && prefix.length > matchedLength) {
			matched = protocol;
			matchedLength = prefix.length;
		}
	}
	return matched;
}
