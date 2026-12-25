import { collectSourceGraph } from "./SourceImportGraph";

/** 校验模块职责而非目录深度。协议转换无网关依赖，观测采样与基础设施不反向加载业务。 */
const leaves = new Set(["types", "shared", "db"]);
const infrastructure = new Set([...leaves, "core", "observability"]);
const http = new Set(["proxy", "management", "middleware", "ui"]);
const adapters = new Set([...infrastructure, "providers", "protocol", "cost"]);

/** 判定一条内部依赖，包含类型边。 */
function reject(from: string, to: string, typeOnly = false, registrationOnly = false): boolean {
	const source = from.split("/")[1]!;
	const target = to.split("/")[1]!;
	if (from === "src/main.ts") {
		return false;
	}
	if (to === "src/main.ts" || to === "src/container.ts") {
		return true;
	}
	if (http.has(target) && source !== target) {
		return true;
	}
	// 路由组合可以调用子路由的注册函数。共享类型、转换和业务实现不能藏在另一个 HTTP 端点里。
	const endpoint = /^src\/(proxy|management|spend|cliproxy)\/.*(?:Endpoints?|WebSocket)\.[cm]?[jt]sx?$/;
	if (endpoint.test(to)) {
		return !(source === target && endpoint.test(from) && registrationOnly);
	}
	if (leaves.has(source)) {
		return !leaves.has(target);
	}
	if (infrastructure.has(source)) {
		return !infrastructure.has(target);
	}
	if (source === "protocol") {
		return target !== "protocol" && !leaves.has(target);
	}
	if (source === "cost") {
		return !infrastructure.has(target) && target !== "cost";
	}
	// 订阅提供商目录和协议描述是共享事实，不能加载账号运行时。
	if (source === "providers") {
		return !adapters.has(target) && to !== "src/subscriptions/SubscriptionProviders.ts";
	}
	if (source === "router") {
		return !adapters.has(target) && !["router", "privacy", "cliproxy"].includes(target);
	}
	// 类型端口描述数据形状，仓储实现只组合仓储与日志投影、会话事实等持久化辅助。
	if (source === "repositories" && !typeOnly) {
		return !infrastructure.has(target) && target !== "repositories" && target !== "spend";
	}
	return false;
}

describe("服务分层与组合入口", () => {
	it("基础设施和共享协议不反向加载业务，装配入口只由 main 引用", () => {
		const graph = collectSourceGraph({ root: process.cwd(), directory: "src" });
		const violations: string[] = [];
		for (const file of graph.files) {
			const from = graph.display(file);
			for (const edge of graph.edgesOf(file)) {
				const to = graph.display(edge.target);
				if (reject(from, to, edge.typeOnly, edge.registrationOnly)) {
					violations.push(from + " -> " + to);
				}
			}
		}
		expect(violations).toEqual([]);
	});
	it("允许组合函数装配同一资源的子路由", () => {
		expect(reject("src/spend/SpendManagementEndpoint.ts", "src/spend/ScopedCostEndpoint.ts", false, true)).toBe(false);
	});
	it.each([
		["management/InternalUserEndpoint", "management/KeyManagementEndpoint", true],
		["proxy/responses/relay", "proxy/ChatCompletionsEndpoint", true],
		["repositories/SpendRepository", "spend/SpendManagementEndpoint", true],
		["core/config/X", "repositories/ConfigRepository", true],
		["core/http/X", "router/Router", true],
		["protocol/Pair", "providers/OpenAI", true],
		["providers/Adapter", "subscriptions/native/Runtime", true],
		["router/Router", "subscriptions/native/Runtime", true],
		["spend/Socket", "container", true],
		["repositories/ImageRepository", "capabilities/Image", true],
		["auth/X", "proxy/LoginEndpoints", true],
		["proxy/X", "management/KeyManagementEndpoint", true],
		["main", "container", false],
		["router/Router", "providers/Adapter", false],
		["core/db/Database", "observability/DatabaseMetrics", false],
		["usecases/runtime/X", "repositories/ConfigRepository", false],
	] as const)("%s -> %s 拦截=%s", (source, target, expected) => {
		expect(reject("src/" + source + ".ts", "src/" + target + ".ts")).toBe(expected);
	});
});
