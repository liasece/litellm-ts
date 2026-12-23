/**
 * CommandCode 上游 `/models` 的 `supported_endpoints` → 网关线协议。
 *
 * 上游每个条目自带 `supported_endpoints`，这是「这条模型能从哪个端点调用」的权威声明，
 * 比按模型名猜家族可靠：`stealth/crux-alpha:free` 只声明 `/chat/completions`，
 * 而按名字推的默认路由是 `/responses`，上游会以 400
 * `Model ... is not available on this endpoint` 拒绝。目录里这类「没有已知家族前缀、
 * 又只能用 chat」的条目不止一个（仅 chat 的条目占 20/118），所以判定必须读声明。
 *
 * 放在 Native 根目录而不是 providers 或 catalog 内：目录解析（catalog/dynamicCatalog）、
 * 上游元信息解析（upstream/commandcode）与请求侧路由（providers/commandcode）三处共用
 * 同一份规则，而 providers/commandcodeProtocol 已经 import catalog 里的基址常量；
 * 若把规则放进任一侧，另一方引用它就会形成循环。本模块只依赖类型。
 */

import type { SubscriptionWireProtocol } from "./types";

/** 端点后缀 → 线协议。用后缀匹配，容忍 `/v1` 前缀与是否带前导斜杠的写法差异。 */
const WIRE_BY_ENDPOINT_SUFFIX: ReadonlyArray<readonly [string, SubscriptionWireProtocol]> = Object.freeze([
	["chat/completions", "chat"],
	["messages", "messages"],
	["responses", "responses"],
]);

/**
 * 多条声明同时存在时的取值顺序。
 *
 * 与 OpenCode Go 的 `UPSTREAM_API_PRIORITY` 一致：越专用、字段越完整的协议越靠前。
 * Responses 能原样承载 namespace 工具与思考摘要，所以三种都支持的模型仍走它——这与
 * 本适配器此前的默认路由相同，不会改变已在生产使用的条目。
 */
const ENDPOINT_PRIORITY: readonly SubscriptionWireProtocol[] = Object.freeze(["responses", "messages", "chat"]);

/**
 * 把单个端点路径映射成线协议。
 * @param endpoint - 上游声明的端点，如 `/chat/completions`、`/v1/messages`
 */
function wireProtocolOfEndpoint(endpoint: string): SubscriptionWireProtocol | undefined {
	const path = endpoint
		.trim()
		.toLowerCase()
		.replace(/[?#].*$/, "")
		.replace(/\/+$/, "");
	if (path.length === 0) {
		return undefined;
	}
	for (const [suffix, protocol] of WIRE_BY_ENDPOINT_SUFFIX) {
		if (path === suffix || path.endsWith(`/${suffix}`)) {
			return protocol;
		}
	}
	return undefined;
}

/**
 * 从上游条目的 `supported_endpoints` 读出声明的线协议。
 *
 * 只认能承接对话的三种端点；条目声明了 `interactions`、`embeddings` 这类非对话端点
 * 而没有任何对话端点时返回 `undefined`，由调用方按「不支持」处理，不能硬套一个端点。
 * @param entry - 上游 `/models` 的单个条目
 * @returns 声明可用的线协议；没有可用声明时为 undefined
 */
export function commandCodeWireProtocolFromEntry(entry: unknown): SubscriptionWireProtocol | undefined {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		return undefined;
	}
	const declared = (entry as Record<string, unknown>)["supported_endpoints"];
	if (!Array.isArray(declared)) {
		return undefined;
	}
	const available = new Set<SubscriptionWireProtocol>();
	for (const item of declared) {
		if (typeof item !== "string") {
			continue;
		}
		const protocol = wireProtocolOfEndpoint(item);
		if (protocol !== undefined) {
			available.add(protocol);
		}
	}
	for (const protocol of ENDPOINT_PRIORITY) {
		if (available.has(protocol)) {
			return protocol;
		}
	}
	return undefined;
}
