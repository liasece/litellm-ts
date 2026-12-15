import { describe, expect, it } from "vitest";
import { aliasFamily } from "./ModelAliasFamilyLogic";
import type { ModelGroupAliases } from "./ModelGroupAliasLogic";

describe("alias family resolution", () => {
	it("classifies opaque GPT and Gemini code names through their targets", () => {
		const aliases: ModelGroupAliases = {
			terra: { targets: ["gpt-5.6-terra"] },
			hydrogen: { targets: ["gemini-4-hydrogen"] },
		};
		expect(aliasFamily(aliases, "terra")).toBe("OpenAI");
		expect(aliasFamily(aliases, "hydrogen")).toBe("Gemini");
	});

	it("prefers the route target over a mismatched record anchor for an extra name", () => {
		const aliases: ModelGroupAliases = {
			"claude-alias": { targets: ["gpt-6-sol"], names: ["terra"] },
		};
		expect(aliasFamily(aliases, "terra")).toBe("OpenAI");
	});

	it("classifies an additional public name that is only a code name", () => {
		const aliases: ModelGroupAliases = {
			"gpt-5.4": { targets: ["gpt-6.1-terra"], names: ["terra"] },
			"gemini-4": { targets: ["gemini-4-hydrogen"], names: ["hydrogen"] },
		};
		expect(aliasFamily(aliases, "terra")).toBe("OpenAI");
		expect(aliasFamily(aliases, "hydrogen")).toBe("Gemini");
	});

	it("keeps a recognizable public name ahead of its cross-family target", () => {
		const aliases: ModelGroupAliases = {
			"claude-opus": { targets: ["gpt-6-astra"] },
			"gpt-6-astra": { targets: ["gpt-6.2-astra"] },
		};
		expect(aliasFamily(aliases, "claude-opus")).toBe("Claude");
	});

	it("follows alias chains and targets that are additional public names", () => {
		const aliases: ModelGroupAliases = {
			sol: { targets: ["terra"] },
			terra: { targets: ["gpt-5.6-sol"] },
			"gpt-5.6-sol": { targets: ["gpt-6-sol"], names: ["sol-extra"] },
			"element-proxy": { targets: ["sol-extra"] },
		};
		expect(aliasFamily(aliases, "sol")).toBe("OpenAI");
		expect(aliasFamily(aliases, "element-proxy")).toBe("OpenAI");
		// 这里故意让附加名指向同一条 GPT 记录，确认记录名也能作为家族线索。
		expect(aliasFamily(aliases, "sol-extra")).toBe("OpenAI");
	});

	it("does not guess when an alias points at more than one family", () => {
		const aliases: ModelGroupAliases = {
			cheap: { targets: ["gpt-5.6-terra", "gemini-4-hydrogen"] },
		};
		expect(aliasFamily(aliases, "cheap")).toBeUndefined();
	});

	it("returns no family for an opaque target that resolves to no known brand", () => {
		expect(aliasFamily({ internal: "some-internal-model" }, "internal")).toBeUndefined();
	});

	it("keeps the free tier alias family-less even though one balanced target is DeepSeek", () => {
		// 生产形态：别名 free 在三个免费模型和一个 DeepSeek 部署之间均衡分发。free 是价格档位，
		// 不是品牌；沿目标链识别只会挑到其中恰好可识别的 DeepSeek，把免费池画成 DeepSeek 家族。
		const aliases: ModelGroupAliases = {
			free: {
				recurse: false,
				targets: ["subq-savant-1.4-free", "commandcode/muse-ember-1.1:free", "local", "deveco/deepseek-v4.1-flash"],
				allocation: "balanced",
			},
		};
		expect(aliasFamily(aliases, "free")).toBeUndefined();
	});

	it("keeps the placement name local family-less even though it routes to a Qwen deployment", () => {
		// 生产形态：别名 local 指向 qwen4-35b-a3b。local 只表示本地部署、没有家族，
		// 不能像 terra 那样沿目标继承成 Qwen；同一映射里的 terra 仍按目标识别为 OpenAI。
		const aliases: ModelGroupAliases = {
			local: "qwen4-35b-a3b",
			terra: { targets: ["gpt-5.6-terra"] },
		};
		expect(aliasFamily(aliases, "local")).toBeUndefined();
		expect(aliasFamily(aliases, "terra")).toBe("OpenAI");
	});
});
