/**
 * 输入 token 估算在选路阶段的触发条件。
 *
 * 生产上多数 deployment 没有 tpm/rpm 上限，这时估算结果不参与任何判定；如果仍然每个
 * 候选都整包 cl100k 编码，长上下文请求会把单事件循环顶住数百毫秒。这里锁住两点：
 * 没有 tpm 上限时不得分词，有 tpm 上限时必须照旧分词。
 */
import * as inputTokens from "../core/utils/inputTokens";
import { Router } from "./Router";
import { mkDeployment } from "./RouterTestHelpers";
import { RoutingStrategyName } from "../types/router";

const messages = [{ role: "user", content: "hello".repeat(2000) }];

describe("选路阶段的输入 token 估算", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("没有 tpm/rpm 上限时不做分词", () => {
		const spy = jest.spyOn(inputTokens, "countInputTokens");
		const router = new Router({
			model_list: [mkDeployment("gpt-4"), mkDeployment("gpt-4-alt")],
			routing_strategy: RoutingStrategyName.LatencyBasedRouting,
			num_retries: 0,
		});

		const selected = router.getAvailableDeployment("gpt-4", messages);

		expect(selected).not.toBeNull();
		expect(spy).not.toHaveBeenCalled();
	});

	it("配了 tpm 上限时仍然分词，保证投影 TPM 与旧行为一致", () => {
		const spy = jest.spyOn(inputTokens, "countInputTokens");
		const router = new Router({
			model_list: [mkDeployment("gpt-4", "gpt-4", { litellm_params: { model: "gpt-4", api_key: "test-key", tpm: 1000 } })],
			routing_strategy: RoutingStrategyName.LatencyBasedRouting,
			num_retries: 0,
		});

		router.getAvailableDeployment("gpt-4", messages);

		expect(spy).toHaveBeenCalled();
	});

	it("字节上界不小于分词结果，可安全用于跳过超窗分词", () => {
		const upperBound = inputTokens.countInputTokenUpperBound(messages);
		const exact = inputTokens.countInputTokens(messages);

		expect(upperBound).toBeGreaterThanOrEqual(exact);
	});

	it("超窗预检先比字节上界，上限远大于请求体时不分词", async () => {
		const spy = jest.spyOn(inputTokens, "countInputTokens");
		const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "chat-1",
					object: "chat.completion",
					created: 1,
					model: "gpt-4",
					choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const deployment = mkDeployment("gpt-4");
		deployment.model_info = { id: "gpt-4", max_input_tokens: 1_000_000 };
		const router = new Router({
			model_list: [deployment],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
			pre_call_checks: true,
		});

		await router.acompletion("gpt-4", messages);

		expect(fetchMock).toHaveBeenCalled();
		expect(spy).not.toHaveBeenCalled();
	});
});
