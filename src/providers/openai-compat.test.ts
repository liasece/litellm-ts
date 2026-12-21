import { OpenAICompatProvider } from "./OpenAICompatProvider";
import type { ModelResponseStream } from "../types/openai";

describe("OpenAICompatProvider", () => {
	const apiKey = "sk-test-key";
	const apiBase = "https://api.example.com/v1";
	let provider: OpenAICompatProvider;

	beforeEach(() => {
		provider = new OpenAICompatProvider(apiKey, apiBase);
	});

	describe("transformRequest", () => {
		it("creates a basic chat completion request", () => {
			const req = provider.transformRequest("gpt-3.5-turbo", [{ role: "user", content: "Hello" }], {});

			expect(req.url).toBe("https://api.example.com/v1/chat/completions");
			expect(req.method).toBe("POST");
			expect(req.headers["Authorization"]).toBe("Bearer sk-test-key");
			expect(req.headers["Content-Type"]).toBe("application/json");
			expect(req.body).toEqual({
				model: "gpt-3.5-turbo",
				messages: [{ role: "user", content: "Hello" }],
			});
			expect(req.model).toBe("gpt-3.5-turbo");
			expect(req.stream).toBe(false);
		});

		it("sets stream flag when stream param is true", () => {
			const req = provider.transformRequest("gpt-3.5-turbo", [{ role: "user", content: "Hi" }], { stream: true });

			expect(req.stream).toBe(true);
			const body = req.body as Record<string, unknown>;
			expect(body.stream).toBe(true);
		});

		it("forwards stream_options when streaming", () => {
			const req = provider.transformRequest("deepseek/deepseek-chat", [{ role: "user", content: "Hi" }], {
				stream: true,
				stream_options: { include_usage: true },
			});

			const body = req.body as Record<string, unknown>;
			expect(body.stream).toBe(true);
			expect(body.stream_options).toEqual({ include_usage: true });
		});

		it("strips stream_options when not streaming", () => {
			const req = provider.transformRequest("deepseek/deepseek-chat", [{ role: "user", content: "Hi" }], {
				stream: false,
				stream_options: { include_usage: true },
			});

			const body = req.body as Record<string, unknown>;
			expect(body.stream).toBeUndefined();
			expect(body.stream_options).toBeUndefined();
		});

		it("strips provider prefix from model name in request body", () => {
			const req = provider.transformRequest("deepseek/deepseek-chat", [{ role: "user", content: "Hello" }], {});

			const body = req.body as Record<string, unknown>;
			expect(body.model).toBe("deepseek-chat");
			expect(req.model).toBe("deepseek/deepseek-chat");
		});

		it("passes through tools, temperature, max_tokens", () => {
			const req = provider.transformRequest("gpt-4", [{ role: "user", content: "Hi" }], {
				temperature: 0.7,
				max_tokens: 100,
				tools: [
					{
						type: "function",
						function: {
							name: "get_weather",
							parameters: { type: "object" },
						},
					},
				],
				tool_choice: "auto",
			});

			const body = req.body as Record<string, unknown>;
			expect(body.temperature).toBe(0.7);
			expect(body.max_tokens).toBe(100);
			expect(body.tools).toBeDefined();
			expect(body.tool_choice).toBe("auto");
		});

		it("sets correct auth header and URL", () => {
			const req = provider.transformRequest("gpt-4", [], {});
			expect(req.url).toBe("https://api.example.com/v1/chat/completions");
			expect(req.headers).toEqual({
				"Content-Type": "application/json",
				Authorization: "Bearer sk-test-key",
			});
			expect(req.method).toBe("POST");
		});
	});

	describe("transformEmbeddingRequest", () => {
		it("builds an embeddings URL and only forwards supported embedding parameters", () => {
			const req = provider.transformEmbeddingRequest("openai/text-embedding-3-small", ["hello"], {
				api_base: "https://proxy.example/v1/chat/completions/",
				api_key: "deployment-key",
				encoding_format: "float",
				dimensions: 256,
				user: "user-1",
				temperature: 0.7,
				stream: true,
				unknown: "drop-me",
			});

			expect(req.url).toBe("https://proxy.example/v1/embeddings");
			expect(req.headers["Authorization"]).toBe("Bearer deployment-key");
			expect(req.body).toEqual({
				model: "text-embedding-3-small",
				input: ["hello"],
				encoding_format: "float",
				dimensions: 256,
				user: "user-1",
			});
			expect(req.stream).toBe(false);
		});

		it.each([
			["https://api.example.com/v1/", "https://api.example.com/v1/embeddings"],
			["https://api.example.com/v1/embeddings", "https://api.example.com/v1/embeddings"],
			["https://api.example.com/v1/chat/completions", "https://api.example.com/v1/embeddings"],
		])("normalizes %s", (base, expected) => {
			const req = provider.transformEmbeddingRequest("embed", "hello", { api_base: base });
			expect(req.url).toBe(expected);
		});
	});

	describe("transformResponse", () => {
		it("把 vLLM 的 reasoning 归入兼容字段，保留上游已有的推理正文", () => {
			const response = provider.transformResponse("qwen4", {
				choices: [
					{ message: { content: "42", reasoning: "计算" } },
					{ message: { reasoning_content: "已有内容", reasoning: "别名" } },
					{ message: { reasoning: { effort: "low" } } },
				],
			});

			expect(response.choices.map((c) => c.message.reasoning_content)).toEqual(["计算", "已有内容", undefined]);
			expect(response.choices[0]!.message.content).toBe("42");
		});

		it("parses a standard chat completion response to ModelResponse", () => {
			const rawResponse = {
				id: "chatcmpl-123",
				object: "chat.completion",
				created: 1_677_652_288,
				model: "gpt-3.5-turbo",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "Hello there!" },
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			};

			const result = provider.transformResponse("gpt-3.5-turbo", rawResponse);

			expect(result.id).toBe("chatcmpl-123");
			expect(result.object).toBe("chat.completion");
			expect(result.created).toBe(1_677_652_288);
			expect(result.model).toBe("gpt-3.5-turbo");
			expect(result.choices).toHaveLength(1);
			expect(result.choices[0]!.index).toBe(0);
			expect(result.choices[0]!.message.role).toBe("assistant");
			expect(result.choices[0]!.message.content).toBe("Hello there!");
			expect(result.choices[0]!.finish_reason).toBe("stop");
			expect(result.usage?.prompt_tokens).toBe(10);
			expect(result.usage?.completion_tokens).toBe(5);
			expect(result.usage?.total_tokens).toBe(15);
		});

		it("保留 OpenAI 标准响应的可选协议字段", () => {
			const result = provider.transformResponse("gpt-4o", {
				id: "chatcmpl-fields",
				object: "chat.completion",
				created: 123,
				model: "upstream-model",
				system_fingerprint: "fp_123",
				service_tier: "priority",
				moderation: { input: { type: "moderation_results" } },
				choices: [
					{
						index: 0,
						finish_reason: "stop",
						logprobs: { content: [], refusal: [] },
						message: {
							role: "assistant",
							content: "",
							refusal: null,
							annotations: [{ type: "url_citation", url_citation: { url: "https://example.com" } }],
							audio: { id: "audio_1", data: "AA==", expires_at: 456, transcript: "hello" },
							function_call: { name: "legacy", arguments: "{}" },
						},
					},
				],
				usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
			});

			expect(result).toMatchObject({
				system_fingerprint: "fp_123",
				service_tier: "priority",
				moderation: { input: { type: "moderation_results" } },
				choices: [
					{
						logprobs: { content: [], refusal: [] },
						message: {
							refusal: null,
							annotations: [{ type: "url_citation", url_citation: { url: "https://example.com" } }],
							audio: { id: "audio_1", data: "AA==", expires_at: 456, transcript: "hello" },
							function_call: { name: "legacy", arguments: "{}" },
						},
					},
				],
			});
		});

		it("上游 id 缺省/空串时回退生成 chatcmpl-<uuid>（PY convert_dict_to_response id or 缺省）", () => {
			const baseResponse = {
				object: "chat.completion",
				created: 1_677_652_288,
				model: "gpt-3.5-turbo",
				choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			};

			const noId = provider.transformResponse("gpt-3.5-turbo", baseResponse);
			expect(noId.id).toMatch(/^chatcmpl-[0-9a-f-]{36}$/);

			const emptyId = provider.transformResponse("gpt-3.5-turbo", { ...baseResponse, id: "" });
			expect(emptyId.id).toMatch(/^chatcmpl-[0-9a-f-]{36}$/);
		});

		it("流式 chunk 缺 id 时补 chatcmpl-<uuid>", async () => {
			const sseBody =
				'data: {"object":"chat.completion.chunk","created":123,"model":"gpt-4","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\ndata: [DONE]\n';
			const response = new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
			const chunks = [];
			for await (const chunk of provider.streamResponse(response)) {
				chunks.push(chunk);
			}
			expect(chunks).toHaveLength(1);
			expect(chunks[0]!.id).toMatch(/^chatcmpl-[0-9a-f-]{36}$/);
		});
	});

	describe("getSupportedParams", () => {
		it("returns list of supported OpenAI params", () => {
			const params = provider.getSupportedParams();
			expect(params).toContain("temperature");
			expect(params).toContain("max_tokens");
			expect(params).toContain("stream");
			expect(params).toContain("tools");
			expect(params).toContain("tool_choice");
			expect(params).toContain("top_p");
			expect(params).toContain("stop");
		});
	});

	describe("streamResponse", () => {
		function createMockResponse(chunks: string[]): Response {
			return new Response(
				new ReadableStream({
					start: function (controller) {
						for (const chunk of chunks) {
							controller.enqueue(new TextEncoder().encode(chunk));
						}
						controller.close();
					},
				}),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		}

		it("把流式 reasoning 增量交给 Chat 聚合，保留空白和末尾没有换行的帧", async () => {
			const response = createMockResponse([
				'data: {"choices":[{"delta":{"reasoning":"A"}}]}\n',
				'data: {"choices":[{"delta":{"reasoning":" "}}]}\n',
				'data: {"choices":[{"delta":{"reasoning_content":"B","reasoning":"B"}}]}\n',
				'data: {"choices":[{"delta":{"reasoning_content":"","reasoning":"C"}}]}',
			]);
			const parts: string[] = [];
			for await (const chunk of provider.streamResponse(response)) {
				parts.push(chunk.choices[0]!.delta.reasoning_content ?? "");
			}
			expect(parts.join("")).toBe("A BC");
		});

		it("parses SSE stream chunks", async () => {
			const chunks = [
				'data: {"id":"1","object":"chat.completion.chunk","created":123,"model":"gpt-4","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}\n',
				'data: {"id":"1","object":"chat.completion.chunk","created":123,"model":"gpt-4","choices":[{"index":0,"delta":{"content":" world"},"finish_reason":null}]}\n',
				"data: [DONE]\n",
			];

			const response = createMockResponse(chunks);

			const results: ModelResponseStream[] = [];
			for await (const chunk of provider.streamResponse(response)) {
				results.push(chunk);
			}

			expect(results).toHaveLength(2);
			expect(results[0]!.choices[0]!.delta.content).toBe("Hello");
			expect(results[1]!.choices[0]!.delta.content).toBe(" world");
		});

		it("handles [DONE] sentinel and stops streaming", async () => {
			const response = createMockResponse(["data: [DONE]\n"]);

			const results: ModelResponseStream[] = [];
			for await (const chunk of provider.streamResponse(response)) {
				results.push(chunk);
			}

			expect(results).toHaveLength(0);
		});

		it("handles [DONE] sentinel at EOF without a trailing newline", async () => {
			const response = createMockResponse(["data: [DONE]"]);

			const results: ModelResponseStream[] = [];
			for await (const chunk of provider.streamResponse(response)) {
				results.push(chunk);
			}

			expect(results).toHaveLength(0);
		});

		it("parses the residual SSE data line at EOF", async () => {
			const response = createMockResponse([
				'data: {"id":"residual","object":"chat.completion.chunk","created":123,"model":"gpt-4","choices":[{"index":0,"delta":{"content":"tail"},"finish_reason":null}]}',
			]);

			const results: ModelResponseStream[] = [];
			for await (const chunk of provider.streamResponse(response)) {
				results.push(chunk);
			}

			expect(results).toHaveLength(1);
			expect(results[0]!.choices[0]!.delta.content).toBe("tail");
		});

		it("rejects malformed SSE data instead of silently dropping accounting-relevant events", async () => {
			const response = createMockResponse(["data: {not-json}\n"]);

			await expect(async () => {
				for await (const _chunk of provider.streamResponse(response)) {
					// consume stream
				}
			}).rejects.toThrow("Provider 返回 malformed SSE event");
		});

		it("handles multiple data lines in one chunk", async () => {
			const response = createMockResponse([
				'data: {"id":"1","object":"chat.completion.chunk","created":123,"model":"gpt-4","choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":null}]}\n' +
					'data: {"id":"1","object":"chat.completion.chunk","created":123,"model":"gpt-4","choices":[{"index":0,"delta":{"content":"!"},"finish_reason":null}]}\n',
				"data: [DONE]\n",
			]);

			const results: ModelResponseStream[] = [];
			for await (const chunk of provider.streamResponse(response)) {
				results.push(chunk);
			}

			expect(results).toHaveLength(2);
			expect(results[0]!.choices[0]!.delta.content).toBe("Hi");
			expect(results[1]!.choices[0]!.delta.content).toBe("!");
		});
	});
});
