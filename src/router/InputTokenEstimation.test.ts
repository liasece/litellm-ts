/**
 * 输入 token 估算在选路阶段的触发条件。
 *
 * 只有每分钟 token 限额检查或无法靠字节上界排除超窗时，才需要实际分词。
 */
import * as inputTokens from "../core/utils/inputTokens";
import type { Message } from "../types/openai";
import { Router } from "./Router";
import { mkDeployment } from "./RouterTestHelpers";
import { RoutingStrategyName } from "../types/router";

const messages = [{ role: "user", content: "hello".repeat(2000) }];

function precheckRouter(limit: number) {
	return new Router({
		model_list: [mkDeployment("gpt-4", "gpt-4", { model_info: { id: "gpt-4", max_input_tokens: limit } })],
		routing_strategy: RoutingStrategyName.SimpleShuffle,
		num_retries: 0,
		pre_call_checks: true,
	});
}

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

	// Responses 的工具回包在进入路由前转换为 Chat 多模态内容。
	const content = [
		{ type: "text", text: "图片描述" },
		{ type: "image_url", image_url: { url: "data:image/png;base64," + "YWJj".repeat(300_000) } },
	];
	it.each([
		{ kind: "普通文本", input: messages, limit: 1_000_000 },
		{ kind: "少量文字带大图", input: [{ role: "tool", tool_call_id: "read", content }] as unknown as Message[], limit: 1024 },
	])("超窗预检中 $kind 的字节上界未超限时不分词", async ({ input, limit }) => {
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
		const router = precheckRouter(limit);
		await router.acompletion("gpt-4", input);

		expect(fetchMock).toHaveBeenCalled();
		expect(spy.mock.calls).toHaveLength(0);
	});

	it("消息顶层的图片类型不能让超长正文跳过超窗校验", async () => {
		const fetchMock = jest.spyOn(global, "fetch").mockRejectedValue(new Error("unexpected upstream request"));
		const router = precheckRouter(128);
		const input = [{ type: "image", role: "user", content: "普通文字 ".repeat(300) }];
		await expect(router.acompletion("gpt-4", input)).rejects.toThrow(/Context window exceeded/);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
