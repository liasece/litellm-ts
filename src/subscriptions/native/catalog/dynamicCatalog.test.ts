import {
	COMMANDCODE_API_BASE,
	OPENCODE_API_BASE,
	OPENKODO_API_BASE,
	OPENKODO_PUBLIC_MODELS_URL,
	builtinCatalogForSource,
	fetchCommandCodeCatalog,
	fetchOpenCodeCatalog,
	fetchOpenKodoCatalog,
} from "./dynamicCatalog";

/** 一次被记录的请求。 */
interface RecordedCall {
	readonly url: string;
	readonly init: RequestInit;
}

/** 用固定响应构造 fetch，并记录每次调用。 */
function mockFetch(status: number, body: unknown): { calls: RecordedCall[]; fetchImpl: typeof fetch } {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(input), init: init ?? {} });
		return {
			ok: status >= 200 && status < 300,
			status: status,
			text: async (): Promise<string> => (typeof body === "string" ? body : JSON.stringify(body)),
		} as unknown as Response;
	}) as unknown as typeof fetch;
	return { calls: calls, fetchImpl: fetchImpl };
}

/** 用抛错构造失败的 fetch。 */
function failingFetch(): { calls: RecordedCall[]; fetchImpl: typeof fetch } {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(input), init: init ?? {} });
		throw new TypeError("fetch failed");
	}) as unknown as typeof fetch;
	return { calls: calls, fetchImpl: fetchImpl };
}

/** 读取被记录请求的请求头。 */
function headersOf(call: RecordedCall): Record<string, string> {
	return { ...(call.init.headers as Record<string, string>) };
}

describe("CommandCode 动态目录", () => {
	it("按插件实现请求 /models 并映射字段与路由", async () => {
		const { calls, fetchImpl } = mockFetch(200, {
			data: [
				{
					id: "anthropic/claude-sonnet-5-5",
					display_name: "Claude Sonnet 5.5",
					description: "Claude via CommandCode",
					context_length: 200000,
					max_output_tokens: 64000,
					input_modalities: ["text", "image"],
					output_modalities: ["text"],
					thinking: { levels: ["low", "high"] },
				},
				{ id: "gpt-6-luna", context_length: "272000", max_output_tokens: "128000" },
				{ id: "gpt-6-luna", display_name: "duplicate" },
				{ display_name: "no id" },
				"opaque",
			],
		});

		const models = await fetchCommandCodeCatalog("cc-key", fetchImpl);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(`${COMMANDCODE_API_BASE}/models`);
		expect(calls[0]?.init.method).toBe("GET");
		expect(headersOf(calls[0]!)).toEqual({ Authorization: "Bearer cc-key", Accept: "application/json" });
		expect(models.map((model) => model.id)).toEqual(["anthropic/claude-sonnet-5-5", "gpt-6-luna"]);
		expect(models[0]).toMatchObject({
			upstreamId: "anthropic/claude-sonnet-5-5",
			displayName: "Claude Sonnet 5.5",
			protocol: "messages",
			metadata: expect.objectContaining({
				contextLength: 200000,
				maxOutputTokens: 64000,
				inputModalities: ["text", "image"],
				outputModalities: ["text"],
			}),
		});
		expect(models[1]).toMatchObject({
			displayName: "gpt-6-luna",
			protocol: "responses",
			metadata: expect.objectContaining({ contextLength: 272000, maxOutputTokens: 128000 }),
		});
	});

	it("兼容裸数组与 {models:[...]} 信封", async () => {
		const array = mockFetch(200, [{ id: "claude-opus-5", display_name: "Opus 5" }]);
		expect((await fetchCommandCodeCatalog("k", array.fetchImpl))[0]).toMatchObject({ id: "claude-opus-5", protocol: "messages" });

		const envelope = mockFetch(200, { models: [{ id: "gpt-6-sol" }] });
		expect((await fetchCommandCodeCatalog("k", envelope.fetchImpl))[0]).toMatchObject({ id: "gpt-6-sol", protocol: "responses" });
	});

	// 回归：`stealth/crux-alpha:free` 只声明 `/chat/completions`，按名称兜底会判成
	// responses，请求被上游以 400 `not available on this endpoint` 拒绝。
	it("按 supported_endpoints 声明路由，声明缺失时才用名称兜底", async () => {
		const { fetchImpl } = mockFetch(200, {
			data: [
				{ id: "stealth/crux-alpha:free", supported_endpoints: ["/chat/completions"] },
				{ id: "claude-opus-5", supported_endpoints: ["/messages"] },
				{ id: "reflection/beam-contributor:free", supported_endpoints: ["/chat/completions", "/responses"] },
				{ id: "deepseek/deepseek-v4.1-flash", supported_endpoints: ["/chat/completions", "/responses", "/messages"] },
				{ id: "legacy-no-endpoints" },
				{ id: "claude-sonnet-5-5" },
			],
		});

		const models = await fetchCommandCodeCatalog("cc-key", fetchImpl);

		expect(models.map((model) => `${model.id}=${model.protocol}`)).toEqual([
			"stealth/crux-alpha:free=chat",
			"claude-opus-5=messages",
			"reflection/beam-contributor:free=responses",
			"deepseek/deepseek-v4.1-flash=responses",
			"legacy-no-endpoints=responses",
			"claude-sonnet-5-5=messages",
		]);
	});

	it("上游返回空列表时按空目录处理，不回退内置列表", async () => {
		const { fetchImpl } = mockFetch(200, { data: [] });
		await expect(fetchCommandCodeCatalog("cc-key", fetchImpl)).resolves.toEqual([]);
	});

	it("没有 key、非 2xx、网络错误、信封缺失与非法 JSON 都回退内置列表", async () => {
		const builtin = builtinCatalogForSource("commandcode");
		const noKey = mockFetch(200, { data: [{ id: "unused" }] });
		await expect(fetchCommandCodeCatalog("   ", noKey.fetchImpl)).resolves.toBe(builtin);
		expect(noKey.calls).toHaveLength(0);

		const rejected = mockFetch(401, { error: "unauthorized" });
		await expect(fetchCommandCodeCatalog("cc-key", rejected.fetchImpl)).resolves.toBe(builtin);

		const offline = failingFetch();
		await expect(fetchCommandCodeCatalog("cc-key", offline.fetchImpl)).resolves.toBe(builtin);

		const drift = mockFetch(200, { models: "not-an-array" });
		await expect(fetchCommandCodeCatalog("cc-key", drift.fetchImpl)).resolves.toBe(builtin);

		const broken = mockFetch(200, "{not json");
		await expect(fetchCommandCodeCatalog("cc-key", broken.fetchImpl)).resolves.toBe(builtin);
	});

	it("内置回退列表是冻结的公开示例模型", () => {
		const builtin = builtinCatalogForSource("commandcode");
		expect(Object.isFrozen(builtin)).toBe(true);
		expect(builtin[0]).toMatchObject({ id: "deepseek/deepseek-v4.1-flash", protocol: "responses", metadata: { builtin: true } });
	});
});

describe("OpenCode Go 动态目录", () => {
	it("按插件实现请求 /models 并按家族前缀给协议", async () => {
		const { calls, fetchImpl } = mockFetch(200, {
			data: [
				{ id: "deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", context_length: 160000 },
				{ id: "minimax-m3", display_name: "MiniMax M3" },
				{ id: "grok-5-mini" },
				{ id: "glm-6" },
				{ id: "mystery-1" },
			],
		});

		const models = await fetchOpenCodeCatalog("oc-key", fetchImpl);

		expect(calls[0]?.url).toBe(`${OPENCODE_API_BASE}/models`);
		expect(headersOf(calls[0]!)).toEqual({ Authorization: "Bearer oc-key", Accept: "application/json" });
		expect(models.map((model) => model.protocol)).toEqual(["chat", "messages", "responses", "chat", undefined]);
		expect(models[0]).toMatchObject({
			id: "deepseek-v4.1-flash",
			upstreamId: "deepseek-v4.1-flash",
			displayName: "DeepSeek V4.1 Flash",
		});
	});

	it("条目自带的 recommended_api / api 优先于名称前缀", async () => {
		const { fetchImpl } = mockFetch(200, {
			data: [
				{ id: "hungerg-free", recommended_api: "chat-completions", api: { "chat-completions": {} } },
				{ id: "claude-haiku-5-5", recommended_api: "messages", api: { messages: {} } },
				{ id: "no-prefix-but-responses", recommended_api: "responses", api: { responses: {} } },
				// 声明只在 api 表里：没有推荐项时仍能判定。
				{ id: "only-api-declared", api: { "chat-completions": {} } },
				// 非对话协议不标协议。
				{ id: "jev-1.14", recommended_api: "systemone", api: { systemone: {} } },
				// 两者都没有时退回名称前缀。
				{ id: "glm-6" },
			],
		});

		const models = await fetchOpenCodeCatalog("oc-key", fetchImpl);
		expect(models.map((model) => model.protocol)).toEqual(["chat", "messages", "responses", "chat", undefined, "chat"]);
	});

	it("没有 key 或上游失败时回退内置列表", async () => {
		const builtin = builtinCatalogForSource("opencode-go");
		const noKey = mockFetch(200, { data: [] });
		await expect(fetchOpenCodeCatalog("", noKey.fetchImpl)).resolves.toBe(builtin);
		expect(noKey.calls).toHaveLength(0);

		const rejected = mockFetch(500, "upstream down");
		await expect(fetchOpenCodeCatalog("oc-key", rejected.fetchImpl)).resolves.toBe(builtin);

		expect(builtin[0]).toMatchObject({ id: "deepseek-v4.1-flash", protocol: "chat", metadata: { builtin: true } });
	});
});

describe("OpenKodo 动态目录", () => {
	it("合并账号目录与公开目录：账号决定可用集合，公开目录补协议与价格元信息", async () => {
		const calls: { url: string; authorization?: string }[] = [];
		const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
			const url = String(input);
			const headers = (init?.headers ?? {}) as Record<string, string>;
			calls.push({ url: url, ...(headers["Authorization"] === undefined ? {} : { authorization: headers["Authorization"] }) });
			const body = url.endsWith("/api/public/models")
				? {
						models: [
							{
								code: "claude-haiku-5-5",
								id: "uuid-1",
								name: "Claude Haiku 5.5",
								provider: "anthropic",
								kind: "chat",
								context_window: 1_000_000,
								max_output: 64_000,
								capabilities: ["text", "reasoning", "vision", "tools"],
								reasoning_efforts: ["low", "medium", "high"],
								architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
							},
							{
								code: "deepseek-v4.1-flash-1017",
								name: "DeepSeek V4.1 Flash 1017",
								provider: "deepseek",
								kind: "chat",
								context_window: 1_000_000,
								max_output: 65_536,
								capabilities: ["text", "reasoning", "responses", "anthropic"],
								reasoning_efforts: ["none", "low", "high", "max"],
							},
							{
								code: "kling-3.0",
								name: "Kling 3.0",
								provider: "other",
								kind: "video",
								capabilities: ["text-to-video"],
							},
							{
								code: "retired-model",
								name: "Retired Model",
								provider: "openai",
								kind: "chat",
								is_active: false,
							},
						],
					}
				: {
						object: "list",
						data: [
							{ id: "claude-haiku-5-5", name: "Claude Haiku 5.5 (your plan)", context_length: 200_000 },
							{ id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", context_length: 1_000_000 },
						],
					};
			return {
				ok: true,
				status: 200,
				text: async (): Promise<string> => JSON.stringify(body),
			} as unknown as Response;
		}) as unknown as typeof fetch;

		const models = await fetchOpenKodoCatalog("ok_live_key", fetchImpl);
		const accountCall = calls.find((call) => call.url === `${OPENKODO_API_BASE}/models`);
		const publicCall = calls.find((call) => call.url === OPENKODO_PUBLIC_MODELS_URL);
		expect(accountCall?.authorization).toBe("Bearer ok_live_key");
		expect(publicCall?.authorization).toBeUndefined();
		expect(models.map((model) => model.id)).toEqual(["claude-haiku-5-5", "deepseek-v4.1-flash-1017"]);
		expect(models[0]).toMatchObject({
			displayName: "Claude Haiku 5.5 (your plan)",
			protocol: "messages",
			metadata: expect.objectContaining({
				contextLength: 200_000,
				maxOutputTokens: 64_000,
				inputModalities: ["text", "image"],
				reasoningEfforts: ["low", "medium", "high"],
				vendor: "anthropic",
			}),
		});
		expect(models[1]).toMatchObject({ protocol: "responses" });
	});

	it("没有 key 时只拉公开目录，并按 capabilities 选择协议", async () => {
		const calls: string[] = [];
		const fetchImpl = (async (input: unknown): Promise<Response> => {
			calls.push(String(input));
			return {
				ok: true,
				status: 200,
				text: async (): Promise<string> =>
					JSON.stringify({
						models: [
							{ code: "glm-5.3", name: "GLM-5.3", provider: "glm", kind: "chat", capabilities: ["text", "tools"] },
							{
								code: "gpt-6-luna",
								name: "GPT-6 Luna",
								provider: "openai",
								kind: "chat",
								capabilities: ["text", "responses"],
							},
						],
					}),
			} as unknown as Response;
		}) as unknown as typeof fetch;

		const models = await fetchOpenKodoCatalog("   ", fetchImpl);
		expect(calls).toEqual([OPENKODO_PUBLIC_MODELS_URL]);
		expect(models.map((model) => model.protocol)).toEqual(["chat", "responses"]);
	});

	it("账号目录失败时仍回退公开目录；两者都失败才回退内置列表", async () => {
		const fetchImpl = (async (input: unknown): Promise<Response> => {
			const url = String(input);
			if (url === `${OPENKODO_API_BASE}/models`) {
				return { ok: false, status: 401, text: async (): Promise<string> => "unauthorized" } as unknown as Response;
			}
			return {
				ok: true,
				status: 200,
				text: async (): Promise<string> =>
					JSON.stringify({ models: [{ code: "glm-5.3", provider: "glm", kind: "chat", capabilities: ["text"] }] }),
			} as unknown as Response;
		}) as unknown as typeof fetch;
		const models = await fetchOpenKodoCatalog("ok_live_key", fetchImpl);
		expect(models.map((model) => model.id)).toEqual(["glm-5.3"]);
		expect(models[0]?.protocol).toBe("chat");

		const failing = (async (): Promise<Response> => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		await expect(fetchOpenKodoCatalog("ok_live_key", failing)).resolves.toBe(builtinCatalogForSource("openkodo"));
	});
});
