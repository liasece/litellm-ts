import type { Deployment } from "../types/router";
import { runWithAppliedFeatures, snapshotAppliedFeatures } from "./AppliedFeatures";
import { clampDeploymentOutputLimit, clampOutputLimit } from "./OutputLimitClamp";

function deployment(model: string, maxOutputTokens?: number, provider = "openai"): Deployment {
	return {
		model_name: "local",
		litellm_params: { model: `${provider}/${model}`, custom_llm_provider: provider },
		model_info: { id: "dep-1", ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens }) },
	};
}

describe("输出上限限缩", () => {
	it("把超限的 max_completion_tokens 压到模型声明的上限，并记入 applied_features", () => {
		const body = { model: "qwen4-35b-a3b", messages: [], max_completion_tokens: 128_000 };
		const features = runWithAppliedFeatures(() => {
			const clamped = clampDeploymentOutputLimit(body, deployment("qwen4-35b-a3b", 49_152));
			expect(clamped).not.toBe(body);
			expect(clamped["max_completion_tokens"]).toBe(49_152);
			return snapshotAppliedFeatures();
		});
		expect(features).toContainEqual({
			id: "output_limit:clamped",
			detail: "max_completion_tokens: 128000 → 49152",
		});
		// 客户端原始请求体不改写：日志与费用仍按调用方声明的值记录。
		expect(body["max_completion_tokens"]).toBe(128_000);
	});

	it("四个入口协议的输出上限字段和 Gemini 的嵌套字段都会被改写", () => {
		expect(clampOutputLimit({ max_tokens: 384_000 }, 131_072)?.body["max_tokens"]).toBe(131_072);
		expect(clampOutputLimit({ max_completion_tokens: 384_000 }, 131_072)?.body["max_completion_tokens"]).toBe(131_072);
		expect(clampOutputLimit({ max_output_tokens: 384_000 }, 131_072)?.body["max_output_tokens"]).toBe(131_072);
		expect(clampOutputLimit({ maxOutputTokens: 384_000 }, 131_072)?.body["maxOutputTokens"]).toBe(131_072);
		const gemini = clampOutputLimit({ generationConfig: { maxOutputTokens: 384_000, temperature: 0.2 } }, 131_072);
		expect(gemini?.body["generationConfig"]).toEqual({ maxOutputTokens: 131_072, temperature: 0.2 });
		expect(gemini?.rewrites).toEqual([{ path: "generationConfig.maxOutputTokens", before: 384_000, after: 131_072 }]);
	});

	it("没有声明上限或未超限时原样放行，非正数上限不生效", () => {
		const body = { max_completion_tokens: 49_152 };
		const dep = deployment("qwen4-35b-a3b", 49_152);
		expect(clampDeploymentOutputLimit(body, dep)).toBe(body);
		expect(clampDeploymentOutputLimit(body, deployment("qwen4-35b-a3b"))).toBe(body);
		expect(clampOutputLimit({ max_tokens: 100 }, 0)).toBeUndefined();
		expect(clampOutputLimit({ max_tokens: 100 }, Number.NaN)).toBeUndefined();
	});

	it("Messages 协议压 max_tokens 时同步把 thinking.budget_tokens 压到上限以下", () => {
		const clamped = clampOutputLimit({ max_tokens: 128_000, thinking: { type: "enabled", budget_tokens: 100_000 } }, 49_152);
		expect(clamped?.body["max_tokens"]).toBe(49_152);
		expect(clamped?.body["thinking"]).toEqual({ type: "enabled", budget_tokens: 48_128 });
		expect(clamped?.rewrites).toEqual([
			{ path: "max_tokens", before: 128_000, after: 49_152 },
			{ path: "thinking.budget_tokens", before: 100_000, after: 48_128 },
		]);
	});

	it("订阅部署由订阅桥按上游目录限缩，这里不重复处理", () => {
		const body = { max_tokens: 128_000 };
		const features = runWithAppliedFeatures(() => {
			const clamped = clampDeploymentOutputLimit(body, deployment("glm-5.3", 49_152, "opencode-go"));
			expect(clamped).toBe(body);
			return snapshotAppliedFeatures();
		});
		expect(features).toBeUndefined();
	});
});
