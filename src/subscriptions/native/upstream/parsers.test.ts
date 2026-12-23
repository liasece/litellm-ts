/**
 * 九家上游解析器的字段映射测试。
 *
 * 每个 fixture 都取自真实上游响应（见 docs 里的探测记录）或官方文档示例；这里验证
 * 的是「不同上游的不同字段名/单位能不能落到同一套归一化字段」，以及上游没给的字段
 * 必须保持 undefined，不能被本地静态目录的值冒充。
 */

import { antigravityUpstreamAdapter } from "./antigravity";
import { claudeUpstreamAdapter } from "./claude";
import { codexUpstreamAdapter } from "./codex";
import { commandcodeUpstreamAdapter } from "./commandcode";
import { kimiUpstreamAdapter } from "./kimi";
import { opencodeUpstreamAdapter } from "./opencode";
import { openKodoUpstreamAdapter } from "./openkodo";
import { xaiUpstreamAdapter } from "./xai";
import { extractEntries } from "./normalize";
import { parseCostMultipliers } from "./peakPricing";

describe("上游模型元信息解析器", () => {
	it("OpenCode：limit/cost/capabilities 归一化，价格从百万 token 换算为 per-token", () => {
		const [entry] = [
			{
				id: "glm-5.3",
				name: "GLM-5.3",
				description: "Flagship GLM model",
				family: "glm",
				canonical_id: "zhipuai/glm-5.3",
				release_date: "2026-08-14",
				limit: { context: 1_000_000, output: 131_072 },
				cost: { text: { input: { price: 1.4, cache: { read: 0.26 } }, output: { price: 4.4 } } },
				capabilities: {
					tools: { supported: true },
					reasoning: { supported: true, effort: ["low", "high", "max"] },
					structured_output: true,
				},
				modalities: { input: ["text"], output: ["text"] },
			},
		];
		const metadata = opencodeUpstreamAdapter.parse([entry]).get("glm-5.3");
		expect(metadata).toMatchObject({
			displayName: "GLM-5.3",
			contextWindow: 1_000_000,
			maxOutputTokens: 131_072,
			inputCostPerToken: 1.4e-6,
			outputCostPerToken: 4.4e-6,
			cacheReadCostPerToken: 2.6e-7,
			supportsTools: true,
			supportsReasoning: true,
			supportsStructuredOutput: true,
			supportsVision: false,
			reasoningLevels: ["low", "high", "max"],
			family: "glm",
			canonicalId: "zhipuai/glm-5.3",
		});
	});

	it("OpenCode：条目声明的 recommended_api 解析成线协议", () => {
		const metadata = opencodeUpstreamAdapter.parse([
			{ id: "hungerg-free", recommended_api: "chat-completions", api: { "chat-completions": {} } },
			{ id: "claude-haiku-5-5", recommended_api: "messages", api: { messages: {} } },
			{ id: "gpt-6-luna", recommended_api: "responses", api: { responses: {} } },
			{ id: "jev-1.14", recommended_api: "systemone", api: { systemone: {} } },
			{ id: "legacy-model", api: { "chat-completions": {}, messages: {} } },
		]);
		expect(metadata.get("hungerg-free")?.protocol).toBe("chat");
		expect(metadata.get("claude-haiku-5-5")?.protocol).toBe("messages");
		expect(metadata.get("gpt-6-luna")?.protocol).toBe("responses");
		// systemone 不是对话协议：不标协议，请求侧据此拒绝承接。
		expect(metadata.get("jev-1.14")?.protocol).toBeUndefined();
		// 没有 recommended_api 时按 api 表取值，多协议按 responses → messages → chat 优先。
		expect(metadata.get("legacy-model")?.protocol).toBe("messages");
	});

	it("CommandCode：只有 context_length，输出上限与价格保持缺省", () => {
		const metadata = commandcodeUpstreamAdapter
			.parse([{ id: "gpt-6-luna", name: "GPT-6 Luna", context_length: 400_000, supported_endpoints: ["/responses"] }])
			.get("gpt-6-luna");
		// 目录里没有倍率也要记下「看过并且没有」，计费侧据此才敢接管峰时规则。
		expect(metadata).toEqual({
			displayName: "GPT-6 Luna",
			contextWindow: 400_000,
			protocol: "responses",
			peakPricingEvaluated: true,
		});
		expect(metadata?.maxOutputTokens).toBeUndefined();
		expect(metadata?.inputCostPerToken).toBeUndefined();
	});

	// 回归：`stealth/crux-alpha:free` 只声明 `/chat/completions`。元信息里不写协议时，
	// 请求侧只能按名字兜底成 responses，上游回 400 `not available on this endpoint`。
	it("CommandCode：把 supported_endpoints 归一化成 protocol，供请求侧选端点", () => {
		const metadata = commandcodeUpstreamAdapter.parse([
			{ id: "stealth/crux-alpha:free", context_length: 1_048_576, supported_endpoints: ["/chat/completions"] },
			{ id: "claude-opus-5", supported_endpoints: ["/messages"] },
			{ id: "reflection/beam-contributor:free", supported_endpoints: ["/chat/completions", "/responses"] },
			{ id: "embeddings-only", supported_endpoints: ["/embeddings"] },
			{ id: "legacy-no-endpoints" },
		]);
		expect(metadata.get("stealth/crux-alpha:free")?.protocol).toBe("chat");
		expect(metadata.get("claude-opus-5")?.protocol).toBe("messages");
		// 多协议保留 responses：与既有默认路由一致，不会改变已在生产使用的条目。
		expect(metadata.get("reflection/beam-contributor:free")?.protocol).toBe("responses");
		// 没有可承接的对话端点时不标协议，请求侧据此回到名称兜底而不是硬套端点。
		expect(metadata.get("embeddings-only")?.protocol).toBeUndefined();
		expect(metadata.get("legacy-no-endpoints")?.protocol).toBeUndefined();
	});

	it("Codex：context_window 与 reasoning levels；不臆造输出上限", () => {
		const metadata = codexUpstreamAdapter
			.parse([
				{
					slug: "gpt-6.2-sol",
					display_name: "GPT-6.2-Sol",
					context_window: 500_000,
					input_modalities: ["text", "image", "audio"],
					supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }],
				},
			])
			.get("gpt-6.2-sol");
		expect(metadata?.contextWindow).toBe(500_000);
		expect(metadata?.supportsVision).toBe(true);
		expect(metadata?.reasoningLevels).toEqual(["low", "medium"]);
		expect(metadata?.maxOutputTokens).toBeUndefined();
	});

	it("Claude：/v1/models 的可空限额由公开目录 runtime 补齐", () => {
		const entries = [
			// 公开 catalog（先合并，limits 可靠）
			{
				id: "claude-opus-5-5",
				name: "Opus 5.5",
				runtime: { max_input_tokens: 1_000_000, max_output_tokens: 128_000, family: "opus" },
			},
			// /v1/models（display_name 与能力；max_* 为 null）
			{
				id: "claude-opus-5-5",
				type: "model",
				display_name: "Opus 5.5 (subscription)",
				max_input_tokens: null,
				max_tokens: null,
				capabilities: { image_input: { supported: true }, thinking: { supported: true }, structured_outputs: { supported: true } },
			},
		];
		const metadata = claudeUpstreamAdapter.parse(entries).get("claude-opus-5-5");
		expect(metadata?.contextWindow).toBe(1_000_000);
		expect(metadata?.maxOutputTokens).toBe(128_000);
		expect(metadata?.supportsVision).toBe(true);
		expect(metadata?.displayName).toBe("Opus 5.5 (subscription)");
	});

	it("Kimi：context_length 与图片/推理能力", () => {
		const metadata = kimiUpstreamAdapter
			.parse([
				{
					id: "kimi-for-coding",
					context_length: 262_144,
					supports_reasoning: true,
					supports_image_in: true,
					display_name: "k2.6-code-preview",
				},
			])
			.get("kimi-for-coding");
		expect(metadata).toMatchObject({
			displayName: "k2.6-code-preview",
			contextWindow: 262_144,
			supportsReasoning: true,
			supportsVision: true,
		});
		expect(metadata?.maxOutputTokens).toBeUndefined();
	});

	it("Antigravity：{models:{id:…}} 映射为条目，maxTokens/maxOutputTokens 生效", () => {
		const entries = extractEntries(
			{
				models: {
					"gemini-3-flash": {
						displayName: "Gemini 3 Flash",
						supportsImages: true,
						supportsThinking: true,
						supportsVideo: true,
						maxTokens: 1_048_576,
						maxOutputTokens: 65_536,
					},
				},
			},
			["models"],
		);
		const metadata = antigravityUpstreamAdapter.parse(entries).get("gemini-3-flash");
		expect(metadata).toMatchObject({
			displayName: "Gemini 3 Flash",
			contextWindow: 1_048_576,
			maxOutputTokens: 65_536,
			supportsVision: true,
			supportsReasoning: true,
		});
	});

	it("xAI：CLI proxy 的 context_window 与 reasoning_efforts 对象数组", () => {
		const metadata = xaiUpstreamAdapter
			.parse([
				{
					id: "grok-4.7",
					name: "Grok 4.7",
					context_window: 500_000,
					reasoning_efforts: [{ value: "high" }, { id: "low" }],
					owned_by: "xAI",
				},
			])
			.get("grok-4.7");
		expect(metadata?.contextWindow).toBe(500_000);
		expect(metadata?.reasoningLevels).toEqual(["high", "low"]);
		expect(metadata?.maxOutputTokens).toBeUndefined();
	});

	it("xAI：官方 API 价格单位是 USD 分 / 100M token", () => {
		const metadata = xaiUpstreamAdapter
			.parse([
				{
					id: "grok-420-reasoning",
					context_length: 256_000,
					prompt_text_token_price: 20_000,
					cached_prompt_text_token_price: 2_000,
					completion_text_token_price: 80_000,
					capabilities: { reasoning_effort: ["low", "medium", "high", "xhigh"] },
				},
			])
			.get("grok-420-reasoning");
		expect(metadata?.inputCostPerToken).toBeCloseTo(2e-6, 12);
		expect(metadata?.cacheReadCostPerToken).toBeCloseTo(2e-7, 12);
		expect(metadata?.outputCostPerToken).toBeCloseTo(8e-6, 12);
		expect(metadata?.reasoningLevels).toEqual(["low", "medium", "high", "xhigh"]);
	});
});

describe("上游声明的计价规则", () => {
	it("OpenCode：cost.multipliers 翻成 UTC 峰时窗口", () => {
		const metadata = opencodeUpstreamAdapter
			.parse([
				{
					id: "deepseek-v4.1-flash",
					cost: {
						text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } },
						multipliers: [
							{
								when: {
									utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
									any: [
										{ all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
										{ all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
									],
								},
								factor: 2,
							},
						],
					},
					go: { monthly_usage: { go: 100, "go-plus": 200, "go-teams": 105 } },
				},
			])
			.get("deepseek-v4.1-flash");
		expect(metadata?.peakPricing).toEqual({
			timezone: "UTC",
			windows: [
				{ days: [1, 2, 3, 4, 5], start: "01:00", end: "04:00" },
				{ days: [1, 2, 3, 4, 5], start: "06:00", end: "10:00" },
			],
			multiplier: 2,
		});
		expect(metadata?.monthlyUsage).toEqual({ go: 100, "go-plus": 200, "go-teams": 105 });
	});

	it("OpenCode：没有 multipliers 与 monthly_usage 时不编造规则", () => {
		const metadata = opencodeUpstreamAdapter
			.parse([{ id: "hungerg-free", cost: { text: { input: { price: 0 } } } }])
			.get("hungerg-free");
		expect(metadata?.peakPricing).toBeUndefined();
		expect(metadata?.monthlyUsage).toBeUndefined();
	});

	it("CommandCode：目录只有上下文，不产出价格与峰时规则", () => {
		const metadata = commandcodeUpstreamAdapter
			.parse([{ id: "deepseek-v4.1-flash", context_length: 1_000_000 }])
			.get("deepseek-v4.1-flash");
		expect(metadata?.peakPricing).toBeUndefined();
		expect(metadata?.monthlyUsage).toBeUndefined();
	});
});

describe("峰时 DSL 的翻译边界", () => {
	it("两种不同倍率无法用单倍率的计费配置表达时放弃翻译", () => {
		// 放弃的意思是交回部署配置兜底，而不是当成没有加价。
		expect(
			parseCostMultipliers([
				{ when: { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] }, factor: 2 },
				{ when: { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] }, factor: 3 },
			]),
		).toBeUndefined();
	});

	it("出现不认识的节点时放弃翻译", () => {
		expect(parseCostMultipliers([{ when: { any: [{ all: [{ utc_months: { in: ["dec"] } }] }] }, factor: 2 }])).toBeUndefined();
		// 只有上界没有下界，说明不是一段区间。
		expect(parseCostMultipliers([{ when: { all: [{ utc_hours: { lt: "04:00" } }] }, factor: 2 }])).toBeUndefined();
	});

	it("扁平写法与缺省星期都能翻成窗口", () => {
		expect(parseCostMultipliers([{ when: { utc_hours: { gte: "09:00", lt: "12:00" } }, factor: 2 }])).toEqual({
			timezone: "UTC",
			windows: [{ days: [1, 2, 3, 4, 5, 6, 7], start: "09:00", end: "12:00" }],
			multiplier: 2,
		});
	});
});

describe("OpenKodo 元信息", () => {
	it("DeepSeek：offpeak 价作为基础价，峰时倍率与官方窗口、节假日一致", () => {
		const metadata = openKodoUpstreamAdapter
			.parse([
				{
					code: "deepseek-v4.1-flash-1017",
					id: "3adedfc5-0e30-4b0a-b9e5-f8a4b51e279b",
					name: "DeepSeek V4.1 Flash 1017",
					provider: "deepseek",
					kind: "chat",
					context_window: 1_000_000,
					max_output: 65_536,
					input_price_micros_per_mtok: 300_000,
					output_price_micros_per_mtok: 1_200_000,
					cached_input_price_micros_per_mtok: 6_000,
					cache_write_price_micros_per_mtok: 0,
					offpeak_input_price_micros_per_mtok: 150_000,
					offpeak_output_price_micros_per_mtok: 600_000,
					offpeak_cached_input_price_micros_per_mtok: 3_000,
					high_rate_threshold_tokens: 0,
					capabilities: ["text", "reasoning", "vision", "tools", "json", "streaming", "responses", "anthropic"],
					reasoning: { supported: true, efforts: ["none", "low", "high", "max"] },
					reasoning_efforts: ["none", "low", "high", "max"],
					architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
					family: "DeepSeek",
				},
			])
			.get("deepseek-v4.1-flash-1017");

		expect(metadata).toMatchObject({
			displayName: "DeepSeek V4.1 Flash 1017",
			contextWindow: 1_000_000,
			maxOutputTokens: 65_536,
			inputCostPerToken: 1.5e-7,
			outputCostPerToken: 6e-7,
			cacheReadCostPerToken: 3e-9,
			cacheWriteCostPerToken: 0,
			supportsTools: true,
			supportsReasoning: true,
			supportsVision: true,
			reasoningLevels: ["none", "low", "high", "max"],
			family: "DeepSeek",
			protocol: "responses",
			peakPricingEvaluated: true,
		});
		expect(metadata?.supportsStructuredOutput).toBeUndefined();
		expect(metadata?.priceTiers).toBeUndefined();
		expect(metadata?.peakPricing).toMatchObject({
			timezone: "Asia/Shanghai",
			multiplier: 2,
			windows: [
				{ days: [1, 2, 3, 4, 5], start: "09:00", end: "12:00" },
				{ days: [1, 2, 3, 4, 5], start: "14:00", end: "18:00" },
			],
		});
		expect(metadata?.peakPricing?.holidays).toContain("2026-10-01");
		expect(metadata?.peakPricing?.holidays).toContain("2027-02-05");
	});

	it("Anthropic 模型走 Messages，并解析长上下文阶梯价；非对话模型被排除", () => {
		const map = openKodoUpstreamAdapter.parse([
			{
				code: "claude-haiku-5-5",
				name: "Claude Haiku 5.5",
				provider: "anthropic",
				kind: "chat",
				context_window: 1_000_000,
				max_output: 64_000,
				input_price_micros_per_mtok: 100_000,
				output_price_micros_per_mtok: 500_000,
				cached_input_price_micros_per_mtok: 10_000,
				cache_write_price_micros_per_mtok: 125_000,
				high_rate_threshold_tokens: 100_000,
				high_input_price_micros_per_mtok: 500_000,
				high_output_price_micros_per_mtok: 2_500_000,
				high_cached_input_price_micros_per_mtok: 50_000,
				high_cache_write_price_micros_per_mtok: 625_000,
				capabilities: ["text", "reasoning", "vision", "tools", "structured", "anthropic"],
				reasoning: { supported: true, efforts: ["low", "medium", "high"] },
			},
			{ code: "kling-3.0", name: "Kling 3.0", provider: "other", kind: "video" },
			{ code: "old-model", name: "Old Model", provider: "openai", kind: "chat", is_active: false },
		]);
		const metadata = map.get("claude-haiku-5-5");
		expect([...map.keys()]).toEqual(["claude-haiku-5-5"]);
		expect(metadata?.protocol).toBe("messages");
		expect(metadata?.supportsStructuredOutput).toBe(true);
		expect(metadata?.peakPricing).toBeUndefined();
		expect(metadata?.peakPricingEvaluated).toBe(true);
		expect(metadata?.priceTiers).toEqual([
			{
				thresholdTokens: 100_000,
				inputCostPerToken: 5e-7,
				outputCostPerToken: 2.5e-6,
				cacheReadCostPerToken: 5e-8,
				cacheWriteCostPerToken: 6.25e-7,
			},
		]);
	});
});
