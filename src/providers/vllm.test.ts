/** vLLM 自建推理服务的出口能力测试。 */

import { VllmProvider } from "./VllmProvider";
import { OpenAICompatProvider } from "./OpenAICompatProvider";

const RESPONSES_ENDPOINTS = { supported_endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"] };

describe("VllmProvider", () => {
	const provider = new VllmProvider("", "http://172.17.0.1:37822/v1");

	it("原生 Responses 出口删掉无法解密的 encrypted_content，保留其余结构", () => {
		const request = provider.transformResponsesRequest(
			"vllm/qwen4-35b-a3b",
			{
				input: [
					{
						type: "reasoning",
						id: "rs_1",
						summary: [{ type: "summary_text", text: "先确认日志" }],
						encrypted_content: "Q-PaDg-foreign",
					},
					{ type: "reasoning", id: "rs_2", summary: [] },
					{ role: "developer", content: "system" },
					{ role: "user", content: "hi" },
				],
				reasoning: { effort: "max", summary: "auto" },
				include: ["reasoning.encrypted_content"],
				max_output_tokens: 49_152,
				stream: true,
			},
			RESPONSES_ENDPOINTS,
		);

		expect(request?.url).toBe("http://172.17.0.1:37822/v1/responses");
		expect(request?.body).toMatchObject({
			model: "qwen4-35b-a3b",
			input: [
				{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "先确认日志" }] },
				{ type: "reasoning", id: "rs_2", summary: [] },
				{ role: "developer", content: "system" },
				{ role: "user", content: "hi" },
			],
			reasoning: { effort: "max", summary: "auto" },
			include: ["reasoning.encrypted_content"],
			max_output_tokens: 49_152,
			stream: true,
		});
		const sent = request?.body as { input: Record<string, unknown>[] };
		expect(sent.input.some((item) => "encrypted_content" in item)).toBe(false);
	});

	it("没有声明 /v1/responses 时不构造原生 Responses 请求", () => {
		expect(provider.transformResponsesRequest("vllm/qwen4-35b-a3b", { input: "hi" }, {})).toBeUndefined();
	});

	it("声明了兼容能力，Chat 出口不受影响", () => {
		expect(provider.upstreamRequestCompatibility().responses?.stripEncryptedReasoning).toBe(true);
		const chat = provider.transformRequest("vllm/qwen4-35b-a3b", [{ role: "user", content: "hi" }], {
			reasoning_effort: "high",
			stream: true,
		});
		expect(chat.url).toBe("http://172.17.0.1:37822/v1/chat/completions");
		expect((chat.body as Record<string, unknown>)["reasoning_effort"]).toBe("high");
	});

	it("仍是 OpenAI 兼容 Provider，复用同一套 Chat/SSE 实现", () => {
		expect(provider).toBeInstanceOf(OpenAICompatProvider);
	});
});
