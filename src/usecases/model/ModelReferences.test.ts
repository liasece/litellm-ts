/**
 * ModelReferences 纯逻辑测试 — 审计与改名级联。
 *
 * 覆盖生产事故的两类缺陷：引用悬空检测（fallback 键/目标、alias 目标、密钥白名单、
 * 环）与改名计划的重写完整性（形态保持、只动目标名字）。哨兵 all-team-models 不算悬空。
 */
import { auditModelReferences, isModelNameResolvable, planModelReferenceRename, type ModelReferenceState } from "./ModelReferences";

function state(overrides: Partial<ModelReferenceState> = {}): ModelReferenceState {
	return {
		groups: ["commandcode/deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash"],
		rows: [
			{
				modelId: "model-1",
				modelName: "commandcode/deepseek-v4.1-flash",
				modelInfo: { fallbacks: ["opencode-go/deepseek-v4.1-flash"] },
			},
		],
		routerSettings: {
			fallbacks: [{ "commandcode/deepseek-v4.1-flash": ["opencode-go/deepseek-v4.1-flash"] }],
			model_group_alias: { "deepseek-v4-flash": "commandcode/deepseek-v4.1-flash" },
		},
		generalSettings: {},
		capabilities: {},
		teams: [{ teamId: "team-1", models: ["commandcode/deepseek-v4.1-flash"] }],
		tokens: [
			{ tokenId: "key-a", models: ["commandcode/deepseek-v4.1-flash", "all-team-models"] },
			{ tokenId: "key-b", models: ["commandcode/deepseek/deepseek-v4.1-flash"] },
		],
		permissions: [{ permissionId: "perm-1", models: ["deepseek-v4-flash"] }],
		...overrides,
	};
}

describe("auditModelReferences", () => {
	it("把密钥白名单里的死名判为悬空，哨兵不算", () => {
		const audit = auditModelReferences(state());
		expect(audit.liveNames).toContain("deepseek-v4-flash");
		expect(audit.dangling).toEqual([
			{ surface: "VerificationToken.models", path: "key-b", name: "commandcode/deepseek/deepseek-v4.1-flash" },
		]);
	});

	it("fallback 键与目标、alias 目标悬空都报出来", () => {
		const audit = auditModelReferences(
			state({
				groups: ["model-a"],
				rows: [{ modelId: "m", modelName: "model-a", modelInfo: {} }],
				routerSettings: {
					fallbacks: [{ "model-a": ["gone-model"] }, { "gone-source": ["model-a"] }],
					model_group_alias: { "alias-x": "gone-model" },
				},
				tokens: [],
				teams: [],
				permissions: [],
			}),
		);
		expect(audit.dangling.map((item) => `${item.surface}:${item.path}=${item.name}`).sort()).toEqual([
			"model_group_alias:alias-x=gone-model",
			"router_settings.fallbacks:gone-source=gone-source",
			"router_settings.fallbacks:model-a=gone-model",
		]);
	});

	it("alias 目标成环判为悬空", () => {
		const audit = auditModelReferences(
			state({
				groups: ["model-a"],
				rows: [{ modelId: "m", modelName: "model-a", modelInfo: {} }],
				routerSettings: { model_group_alias: { "alias-a": "alias-b", "alias-b": "alias-a" } },
				tokens: [],
				teams: [],
				permissions: [],
			}),
		);
		expect(
			audit.dangling
				.filter((item) => item.surface === "model_group_alias_cycle")
				.map((item) => item.path)
				.sort(),
		).toEqual(["alias-a", "alias-b"]);
	});

	it("附加名字也是现行名字，目标悬空只报一次", () => {
		const audit = auditModelReferences(
			state({
				groups: ["model-a"],
				rows: [{ modelId: "m", modelName: "model-a", modelInfo: {} }],
				routerSettings: {
					model_group_alias: { "alias-a": { targets: ["gone-model"], names: ["alias-b", "alias-c"] } },
				},
				tokens: [],
				teams: [],
				permissions: [],
			}),
		);
		expect(audit.aliasKeys).toEqual(["alias-a", "alias-b", "alias-c"]);
		expect(audit.liveNames).toEqual(expect.arrayContaining(["alias-b", "alias-c"]));
		expect(audit.dangling).toEqual([{ surface: "model_group_alias", path: "alias-a", name: "gone-model" }]);
	});

	it("附加名字参与环检测", () => {
		const audit = auditModelReferences(
			state({
				groups: ["model-a"],
				rows: [{ modelId: "m", modelName: "model-a", modelInfo: {} }],
				routerSettings: { model_group_alias: { "alias-a": { targets: ["alias-b"], names: ["alias-b"] } } },
				tokens: [],
				teams: [],
				permissions: [],
			}),
		);
		expect(
			audit.dangling
				.filter((item) => item.surface === "model_group_alias_cycle")
				.map((item) => item.path)
				.sort(),
		).toEqual(["alias-a", "alias-b"]);
	});
});

describe("isModelNameResolvable", () => {
	it("组名直接可解析，别名沿主目标走到组名也可解析", () => {
		const resolvable = (): ModelReferenceState =>
			state({
				groups: ["target-group"],
				rows: [{ modelId: "m", modelName: "target-group", modelInfo: {} }],
				routerSettings: { model_group_alias: { "public-name": "target-group", chained: "public-name" } },
				teams: [],
				tokens: [],
				permissions: [],
			});
		expect(isModelNameResolvable(resolvable(), "target-group")).toBe(true);
		expect(isModelNameResolvable(resolvable(), "public-name")).toBe(true);
		expect(isModelNameResolvable(resolvable(), "chained")).toBe(true);
	});

	it("别名目标断链或成环都算解析不到", () => {
		const dangling = state({
			groups: [],
			rows: [],
			routerSettings: { model_group_alias: { "public-name": "gone-model" } },
			teams: [],
			tokens: [],
			permissions: [],
		});
		expect(isModelNameResolvable(dangling, "public-name")).toBe(false);
		expect(isModelNameResolvable(dangling, "unrelated")).toBe(false);

		const cyclic = state({
			groups: [],
			rows: [],
			routerSettings: { model_group_alias: { "alias-a": "alias-b", "alias-b": "alias-a" } },
			teams: [],
			tokens: [],
			permissions: [],
		});
		expect(isModelNameResolvable(cyclic, "alias-a")).toBe(false);
	});

	it("多目标只看首个配置目标：第一目标断链就是解析不到", () => {
		const target = state({
			groups: ["target-group"],
			rows: [{ modelId: "m", modelName: "target-group", modelInfo: {} }],
			routerSettings: { model_group_alias: { "public-name": { targets: ["gone-model", "target-group"] } } },
			teams: [],
			tokens: [],
			permissions: [],
		});
		expect(isModelNameResolvable(target, "public-name")).toBe(false);
	});
});

describe("planModelReferenceRename", () => {
	it("组名善后：重写 fallback 目标、alias 目标、密钥白名单并保持 recurse 形态", () => {
		const before = state({
			routerSettings: {
				fallbacks: [{ "old-name": { targets: ["opencode-go/deepseek-v4.1-flash"], recurse: false } }],
				model_group_alias: { "deepseek-v4-flash": "old-name" },
			},
			groups: ["old-name", "opencode-go/deepseek-v4.1-flash"],
			tokens: [{ tokenId: "key-b", models: ["old-name"] }],
			teams: [],
			permissions: [],
		});
		const changes = planModelReferenceRename(before, "old-name", "commandcode/deepseek-v4.1-flash");
		expect(changes.routerSettings).toMatchObject({
			fallbacks: [{ "commandcode/deepseek-v4.1-flash": { targets: ["opencode-go/deepseek-v4.1-flash"], recurse: false } }],
			model_group_alias: { "deepseek-v4-flash": "commandcode/deepseek-v4.1-flash" },
		});
		expect(changes.tokens).toEqual([{ tokenId: "key-b", models: ["commandcode/deepseek-v4.1-flash"] }]);
		expect(changes.counts).toContainEqual({ surface: "router_settings.fallbacks", rewritten: 1 });
		expect(changes.counts).toContainEqual({ surface: "model_group_alias", rewritten: 1 });
	});

	it("附加名字改名：只改 names 数组，不移动 map key", () => {
		const before = state({
			routerSettings: {
				model_group_alias: {
					grouped: { targets: ["model-a"], names: ["old-name", "other"] },
					consumer: { targets: ["old-name"] },
				},
			},
			groups: ["model-a"],
			tokens: [{ tokenId: "key", models: ["old-name"] }],
			teams: [],
			permissions: [],
		});
		const changes = planModelReferenceRename(before, "old-name", "new-name", true);
		expect(changes.routerSettings).toMatchObject({
			model_group_alias: {
				grouped: { targets: ["model-a"], names: ["new-name", "other"] },
				consumer: { targets: ["new-name"] },
			},
		});
		expect(changes.tokens).toEqual([{ tokenId: "key", models: ["new-name"] }]);
	});

	it("改旧式 {model} 的目标时保留 model 字段，不凭空写 targets", () => {
		const before = state({
			routerSettings: { model_group_alias: { legacy: { model: "old-name", hidden: true } } },
			tokens: [],
			teams: [],
			permissions: [],
		});
		const changes = planModelReferenceRename(before, "old-name", "new-name");
		expect(changes.routerSettings).toMatchObject({
			model_group_alias: { legacy: { model: "new-name", hidden: true } },
		});
		expect(changes.routerSettings?.model_group_alias).not.toHaveProperty("legacy.targets");
	});

	it("别名改名：连同别名键一起改写，目标名字不受影响", () => {
		const before = state({
			routerSettings: {
				fallbacks: [{ "old-alias": ["opencode-go/deepseek-v4.1-flash"] }],
				model_group_alias: { "old-alias": "commandcode/deepseek-v4.1-flash" },
			},
			teams: [{ teamId: "team-1", models: ["old-alias"] }],
			tokens: [],
			permissions: [],
		});
		const changes = planModelReferenceRename(before, "old-alias", "new-alias", true);
		expect(changes.routerSettings).toMatchObject({
			fallbacks: [{ "new-alias": ["opencode-go/deepseek-v4.1-flash"] }],
			model_group_alias: { "new-alias": "commandcode/deepseek-v4.1-flash" },
		});
		expect(changes.teams).toEqual([{ teamId: "team-1", models: ["new-alias"] }]);
	});

	it("模型行自身的 override 与 fallbacks、websearch 与能力执行模型一并重写", () => {
		const before = state({
			groups: ["target-group"],
			rows: [
				{
					modelId: "row-1",
					modelName: "row-one",
					modelInfo: { override_model_name: "old-name", fallbacks: ["old-name"], tier: "paid" },
				},
			],
			generalSettings: { websearch_override_target_model: "old-name" },
			capabilities: { web: { executors: [{ model: "old-name", type: "builtin" }, { model: "target-group" }] } },
			routerSettings: {},
			tokens: [],
			teams: [],
			permissions: [],
		});
		const changes = planModelReferenceRename(before, "old-name", "target-group");
		expect(changes.rows).toEqual([
			{ modelId: "row-1", modelInfo: { override_model_name: "target-group", fallbacks: ["target-group"], tier: "paid" } },
		]);
		expect(changes.generalSettings).toEqual({ websearch_override_target_model: "target-group" });
		expect(changes.capabilities).toEqual({
			web: { executors: [{ model: "target-group", type: "builtin" }, { model: "target-group" }] },
		});
		expect(changes.counts).toContainEqual({ surface: "model_info", rewritten: 2 });
		expect(changes.counts).toContainEqual({ surface: "builtin_capabilities", rewritten: 1 });
	});

	it("Codex API 的默认目标与逐 slug 映射都参与改名级联", () => {
		const before = state({
			groups: ["old-name", "target-group"],
			rows: [{ modelId: "m", modelName: "old-name", modelInfo: {} }],
			generalSettings: {
				codex_api: {
					default_model: "old-name",
					aliases: { "gpt-6.3-astra": "old-name", "gpt-6.2-sol": "target-group" },
				},
				keep: true,
			},
			routerSettings: {},
			tokens: [],
			teams: [],
			permissions: [],
		});
		const audit = auditModelReferences(before);
		expect(audit.dangling).toEqual([]);
		const changes = planModelReferenceRename(before, "old-name", "target-group");
		expect(changes.generalSettings).toEqual({
			keep: true,
			codex_api: {
				default_model: "target-group",
				aliases: { "gpt-6.3-astra": "target-group", "gpt-6.2-sol": "target-group" },
			},
		});
		expect(changes.counts).toContainEqual({ surface: "general_settings", rewritten: 2 });
	});

	it("Codex API 指向不存在模型时审计报告悬空引用", () => {
		const audit = auditModelReferences(
			state({
				groups: ["target-group"],
				rows: [{ modelId: "m", modelName: "target-group", modelInfo: {} }],
				generalSettings: {
					codex_api: { default_model: "gone-default", aliases: { "gpt-6.3-astra": "gone-alias" } },
				},
				routerSettings: {},
				tokens: [],
				teams: [],
				permissions: [],
			}),
		);
		expect(audit.dangling).toEqual([
			{ surface: "general_settings.codex_api.default_model", path: "default_model", name: "gone-default" },
			{ surface: "general_settings.codex_api.aliases", path: "gpt-6.3-astra", name: "gone-alias" },
		]);
	});

	it("没有引用时不产生任何变更", () => {
		const before = state();
		const changes = planModelReferenceRename(before, "unreferenced-old", "opencode-go/deepseek-v4.1-flash");
		expect(changes.routerSettings).toBeUndefined();
		expect(changes.rows).toEqual([]);
		expect(changes.teams).toEqual([]);
		expect(changes.tokens).toEqual([]);
		expect(changes.permissions).toEqual([]);
		expect(changes.counts).toEqual([]);
	});
});
