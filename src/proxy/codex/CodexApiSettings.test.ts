import {
	CODEX_DEFAULT_MODELS,
	codexApiTargetFor,
	isCodexDefaultModel,
	readCodexApiSettings,
	resolveCodexRequestModel,
	validateCodexApiSettings,
} from "./CodexApiSettings";

const routable = new Set(["deepseek-v4", "solar", "legacy"]);
const hasModel = (model: string): boolean => routable.has(model);

describe("Codex API settings", () => {
	it("keeps all default slugs unique and includes retired Codex model names", () => {
		const slugs = CODEX_DEFAULT_MODELS.map((model) => model.slug);
		expect(new Set(slugs).size).toBe(slugs.length);
		expect(slugs).toEqual(expect.arrayContaining(["gpt-6.3-astra", "gpt-5.6-terra", "gpt-5.4", "codex-auto-review"]));
		expect(isCodexDefaultModel("gpt-6.3-astra")).toBe(true);
		expect(isCodexDefaultModel("deepseek-v4")).toBe(false);
	});

	it("reads a tolerant runtime view but strictly validates writes", () => {
		expect(
			readCodexApiSettings({ codex_api: { default_model: " deepseek-v4 ", aliases: { "gpt-6.3-astra": " solar ", broken: 1 } } }),
		).toEqual({
			default_model: "deepseek-v4",
			aliases: { "gpt-6.3-astra": "solar" },
		});
		expect(validateCodexApiSettings({ default_model: "deepseek-v4", aliases: { "gpt-6.3-astra": "solar" } }, hasModel)).toEqual({
			default_model: "deepseek-v4",
			aliases: { "gpt-6.3-astra": "solar" },
		});
		expect(() => validateCodexApiSettings({ aliases: { "gpt-6.3-astra": "missing" } }, hasModel)).toThrow(
			/target model does not exist/,
		);
		expect(() => validateCodexApiSettings({ aliases: { "not-a-codex-slug": "solar" } }, hasModel)).toThrow(
			/Unknown Codex default model alias/,
		);
		expect(() => validateCodexApiSettings({ default_model: "missing" }, hasModel)).toThrow(/target model does not exist/);
		expect(() => validateCodexApiSettings({ aliases: [] }, hasModel)).toThrow(/aliases must be an object/);
	});

	it("resolves explicit target before default target and falls back to the same-named model group", () => {
		const settings = {
			default_model: "deepseek-v4",
			aliases: { "gpt-6.3-astra": "solar", "gpt-6.2-sol": "legacy" },
		};
		expect(codexApiTargetFor("gpt-6.3-astra", settings, hasModel)).toBe("solar");
		expect(codexApiTargetFor("gpt-6.2-sol", settings, hasModel)).toBe("legacy");
		expect(codexApiTargetFor("gpt-6-astra", settings, hasModel)).toBe("deepseek-v4");
		expect(codexApiTargetFor("gpt-6-astra", { aliases: {} }, hasModel)).toBeUndefined();
		expect(codexApiTargetFor("gpt-6-astra", { aliases: {} }, (model) => hasModel(model) || model === "gpt-6-astra")).toBe(
			"gpt-6-astra",
		);
		expect(codexApiTargetFor("legacy", { aliases: {} }, hasModel)).toBeUndefined();
		expect(codexApiTargetFor("gpt-6.3-astra", { aliases: { "gpt-6.3-astra": "deepseek-v4" } }, hasModel)).toBe("deepseek-v4");
		expect(codexApiTargetFor("gpt-6.3-astra", { default_model: "missing", aliases: { "gpt-6.3-astra": "solar" } }, hasModel)).toBe(
			"solar",
		);
	});

	it("maps default aliases and lets ordinary model names pass through", () => {
		const settings = { default_model: "deepseek-v4", aliases: { "gpt-6.3-astra": "solar" } };
		expect(resolveCodexRequestModel("gpt-6.3-astra", settings, hasModel)).toBe("solar");
		expect(resolveCodexRequestModel("gpt-6.2-sol", settings, hasModel)).toBe("deepseek-v4");
		expect(resolveCodexRequestModel("deepseek-v4", settings, hasModel)).toBe("deepseek-v4");
		expect(() => resolveCodexRequestModel("gpt-6.2-sol", { aliases: {} }, hasModel)).toThrow(/Codex model alias is not configured/);
	});
});
