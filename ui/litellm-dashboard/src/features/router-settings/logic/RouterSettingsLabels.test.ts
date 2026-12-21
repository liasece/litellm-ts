import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "@/features/platform/i18n/Locale";
import {
	configFieldDescription,
	configFieldLabel,
	routerFieldDescription,
	routerFieldLabel,
	routingStrategyDescription,
	routingStrategyLabel,
} from "./RouterSettingsLabels";

describe("router settings labels", () => {
	afterEach(() => setLocale("en-US"));

	it("translates the reported reliability fields instead of showing backend English in Chinese mode", () => {
		setLocale("zh-CN");
		expect(routerFieldLabel("allowed_fails", "Allowed Fails")).toBe("允许失败次数");
		expect(routerFieldLabel("cooldown_time", "Cooldown Time")).toBe("冷却时间");
		expect(routerFieldLabel("num_retries", "Number of Retries")).toBe("重试次数");
		expect(routerFieldLabel("routing_strategy", "Routing Strategy")).toBe("路由策略");
		expect(routerFieldLabel("enable_tag_filtering", "Enable Tag Filtering")).toBe("启用标签筛选");
		expect(routerFieldDescription("allowed_fails", "Number of times …")).toBe("一个部署在进入冷却前允许失败的次数");
		expect(routingStrategyDescription("simple-shuffle", "Randomly picks …")).toBe("从列表中随机选择部署，简单且快速。");
		expect(routingStrategyLabel("simple-shuffle", "simple-shuffle")).toBe("简单随机");
		expect(routerFieldLabel("search_tools", "search_tools")).toBe("搜索工具");
		expect(configFieldLabel("max_parallel_requests", "max_parallel_requests")).toBe("最大并行请求数");
		expect(configFieldDescription("max_parallel_requests", "maximum parallel requests for each api key")).toBe(
			"每个 API 密钥的最大并行请求数",
		);
	});

	it("keeps unknown server metadata verbatim and keeps English server metadata unchanged by default", () => {
		setLocale("zh-CN");
		expect(routerFieldLabel("future_field", "future_field")).toBe("future_field");
		expect(routerFieldDescription("future_field", "Server description")).toBe("Server description");
		expect(routingStrategyLabel("future_strategy", "future_strategy")).toBe("future_strategy");
		setLocale("en-US");
		expect(routingStrategyLabel("simple-shuffle", "simple-shuffle")).toBe("simple-shuffle");
		expect(routerFieldLabel("allowed_fails", "Allowed Fails")).toBe("Allowed Fails");
		expect(routerFieldDescription("num_retries", "Number of retries for failed requests")).toBe(
			"Number of retries for failed requests",
		);
	});
});
