import { RoutingStrategyName, type Deployment } from "../types/router";
import { Router, ROUTER_CALL_TYPE_PARAM, ROUTER_RESPONSES_BODY_PARAM } from "./Router";
import { checkReasoningResponse, guardReasoningStream } from "./ReasoningRepetition";

const target: Deployment = {
	model_name: "local",
	litellm_params: { model: "openai/qwen4-35b-a3b", custom_llm_provider: "vllm", supported_endpoints: ["/v1/responses"] },
	model_info: { id: "dep-1" },
};
const repeated = "Proceed. Emit. Now. Final. Now. Let me emit. ".repeat(220);
const varied = Array.from({ length: 1400 }, (_, i) => String(i).padStart(4, "0")).join(" ");
const delta = (text: string) => ({ type: "response.reasoning_text.delta", delta: text });

async function collect(stream: AsyncIterable<unknown>) {
	const frames: unknown[] = [];
	for await (const frame of stream) {
		frames.push(frame);
	}
	return frames;
}

describe("自建 Qwen4 推理重复", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});
	it("原生 Responses 跨帧换序空转会释放读取锁并取消上游，不能以成功终态收尾", async () => {
		const cancel = jest.fn();
		const response = new Response(
			new ReadableStream({
				start(controller) {
					for (const part of repeated.match(/.{1,153}/g) ?? []) {
						controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(delta(part)) + "\n\n"));
					}
				},
				cancel: cancel,
			}),
		);
		const fetch = jest.spyOn(global, "fetch").mockResolvedValueOnce(response);
		const router = new Router({ model_list: [target], routing_strategy: RoutingStrategyName.SimpleShuffle, num_retries: 0 });
		const result = await router.acompletion("local", [{ role: "user", content: "hi" }], {
			stream: true,
			[ROUTER_CALL_TYPE_PARAM]: "responses",
			[ROUTER_RESPONSES_BODY_PARAM]: { model: "local", input: "hi", stream: true },
		});
		await expect(collect(result["stream"] as AsyncGenerator<unknown>)).rejects.toMatchObject({
			statusCode: 502,
			errorType: "repetition_detected",
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(router.getActiveRequestCount()).toBe(0);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(response.body?.locked).toBe(false);
	});

	it.each([
		{ choices: [{ index: 0, delta: { reasoning_content: repeated } }] },
		{ type: "content_block_delta", delta: { type: "thinking_delta", thinking: repeated } },
	])("Chat 和 Messages 思考增量也能终止", async (frame) => {
		async function* frames() {
			yield frame;
		}
		await expect(collect(guardReasoningStream(frames(), new Response(), target))).rejects.toThrow("repetition_detected");
	});

	it("不重复累计终态快照，不检查正文、工具参数，不合并多个 choice，正常推理重置连续计数", async () => {
		const short = repeated.slice(0, 6144);
		const frames = [
			delta(short),
			{ type: "response.reasoning_text.done", text: short },
			delta(varied),
			delta(short),
			{ type: "response.output_text.delta", delta: repeated },
			{ type: "response.function_call_arguments.delta", delta: repeated },
		];
		async function* source() {
			yield* frames;
		}
		await expect(collect(guardReasoningStream(source(), new Response(), target))).resolves.toEqual(frames);
		const choices = [0, 1].map((index) => ({ index: index, message: { reasoning: short, content: repeated } }));
		expect(() => checkReasoningResponse(target, { choices: choices })).not.toThrow();
	});

	it("允许工具调用前暂时重复的演算，持续空转仍要中止", () => {
		const sequence = Array.from({ length: 80 }, (_, i) => String(i).padStart(4, "0")).join("");
		const window = sequence.repeat(7).slice(0, 2048);
		const reasoning = (count: number) => ({ choices: [{ message: { reasoning: window.repeat(count) } }] });
		expect(() => checkReasoningResponse(target, reasoning(8))).not.toThrow();
		expect(() => checkReasoningResponse(target, reasoning(10))).toThrow("repetition_detected");
	});
	it("非流式检查完整思考，跳过其他模型和提供商", () => {
		const output = { output: [{ type: "reasoning", content: [{ text: repeated }] }] };
		expect(() => checkReasoningResponse(target, output)).toThrow("repetition_detected");
		expect(() => checkReasoningResponse(target, { content: [{ type: "thinking", thinking: repeated }] })).toThrow(
			"repetition_detected",
		);
		expect(() => checkReasoningResponse(target, { choices: [{ message: { reasoning: repeated } }] })).toThrow("repetition_detected");
		for (const params of [{ custom_llm_provider: "openai" }, { model: "openai/qwen4-max" }]) {
			const other = { ...target, litellm_params: { ...target.litellm_params, ...params } };
			expect(() => checkReasoningResponse(other, output)).not.toThrow();
		}
	});
});
