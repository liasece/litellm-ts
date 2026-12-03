import { LlmProviders } from "../types/provider";
import { SubscriptionProvider } from "./SubscriptionProvider";

describe("SubscriptionProvider", () => {
	const provider = new SubscriptionProvider(LlmProviders.CodexSubscription);

	it("forwards the complete OpenAI request without leaking LiteLLM connection parameters", () => {
		const request = provider.transformRequest("gpt-5.4", [{ role: "user", content: "hello" }], {
			stream: true,
			reasoning: { effort: "xhigh" },
			custom_future_field: { enabled: true },
			api_base: "http://127.0.0.1:8317",
			api_key: "must-not-appear-in-body",
			custom_llm_provider: "codex-subscription",
		});

		expect(request.url).toBe("litellm-subscription://codex/chat");
		expect(request.headers.Authorization).toBeUndefined();
		expect(request.body).toMatchObject({
			model: "gpt-5.4",
			messages: [{ role: "user", content: "hello" }],
			reasoning: { effort: "xhigh" },
			custom_future_field: { enabled: true },
		});
		expect(request.body).not.toHaveProperty("api_key");
		expect(request.body).not.toHaveProperty("api_base");
		expect(request.body).not.toHaveProperty("custom_llm_provider");
	});

	it("strips LiteLLM deployment config that strict subscription upstreams reject", () => {
		// 复现 opencode-go `beam-free` 的健康检查请求：litellm_params 里带 Python proxy
		// 写的 guardrails 等部署字段，订阅上游会以 unsupported_parameter 拒绝。
		const request = provider.transformRequest("beam-free", [{ role: "user", content: "health-check" }], {
			stream: false,
			temperature: 0.2,
			max_tokens: 16,
			guardrails: [],
			merge_reasoning_content_in_choices: true,
			use_in_pass_through: false,
			use_litellm_proxy: true,
			vector_store_ids: [],
			tags: ["default"],
			input_cost_per_token: 0,
			output_cost_per_token: 0,
			cache_read_input_token_cost: 0,
			cache_creation_input_token_cost: 0,
			weight: 1,
			health_check_timeout: 10,
			extra_headers: { "x-health": "yes" },
			api_key: "must-not-appear-in-body",
		});

		expect(request.body).toEqual({
			model: "beam-free",
			messages: [{ role: "user", content: "health-check" }],
			stream: false,
			temperature: 0.2,
			max_tokens: 16,
		});
	});

	it("builds an Anthropic-native upstream attempt for the Messages endpoint", () => {
		const request = provider.transformRequest("claude-sonnet-4-5", [], {
			anthropic_version: "2023-06-01",
		});

		expect(request.url).toBe("litellm-subscription://codex/messages");
		expect(request.headers["anthropic-version"]).toBe("2023-06-01");
		expect(request.headers["x-api-key"]).toBeUndefined();
	});

	it("builds a standard image-generation upstream request without connection fields", () => {
		const request = provider.transformImageRequest("gpt-image-2", "draw a cat", {
			response_format: "b64_json",
			output_format: "png",
			api_key: "must-not-appear-in-body",
			api_base: "http://wrong.example",
			custom_llm_provider: "codex-subscription",
		});

		expect(request.url).toBe("litellm-subscription://codex/images/generations");
		expect(request.headers.Authorization).toBeUndefined();
		expect(request.body).toEqual({
			model: "gpt-image-2",
			prompt: "draw a cat",
			response_format: "b64_json",
			output_format: "png",
		});
	});

	it("returns the CLIProxy response object without normalizing away native fields", () => {
		const response = {
			id: "chatcmpl-native",
			object: "chat.completion",
			created: 1,
			model: "gpt-5.4",
			choices: [],
			usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
			new_provider_field: { preserved: true },
		};

		expect(provider.transformResponse("gpt-5.4", response)).toBe(response);
	});

	it("builds a multipart image-edit request without logging image bytes", async () => {
		const request = provider.transformImageEditRequest(
			"gpt-image-2",
			"add a red hat",
			[{ data: Buffer.from("source"), mediaType: "image/png" }],
			{ quality: "high", api_key: "must-not-appear" },
		);

		expect(request.url).toBe("litellm-subscription://codex/images/edits");
		expect(request.bodyEncoding).toBe("raw");
		expect(request.headers).toEqual({});
		expect(request.logBody).toEqual({
			model: "gpt-image-2",
			prompt: "add a red hat",
			image: [{ media_type: "image/png", byte_length: 6 }],
			quality: "high",
		});
		const form = request.body as FormData;
		expect(form.get("model")).toBe("gpt-image-2");
		expect(form.get("prompt")).toBe("add a red hat");
		expect(form.get("image")).toBeInstanceOf(Blob);
	});
});

describe("SubscriptionProvider native Responses", () => {
	const provider = new SubscriptionProvider(LlmProviders.CodexSubscription);

	it("builds a native Responses request that keeps the upstream web_search tool", () => {
		const request = provider.transformResponsesRequest(
			"gpt-6-luna",
			{
				model: "gpt-6-luna",
				input: [{ role: "user", content: "search the web" }],
				tools: [{ type: "web_search" }],
				stream: false,
				supported_endpoints: ["/v1/chat/completions"],
			},
			{},
		);

		expect(request.url).toBe("litellm-subscription://codex/responses");
		expect(request.responseProtocol).toBe("responses");
		expect(request.headers.Authorization).toBeUndefined();
		expect(request.stream).toBe(false);
		expect(request.body).toMatchObject({
			model: "gpt-6-luna",
			store: false,
			tools: [{ type: "web_search" }],
		});
		expect(request.body).not.toHaveProperty("supported_endpoints");
	});
});
