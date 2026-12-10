import { appliedFeatureTooltip, appliedFeatures, subscriptionAccountInlineText } from "./LogsAppliedFeaturesLogic";
import type { LogEntry } from "../support/LogsModels";

/**
 * Feature 列的后端 id 与前端映射是两份代码：后端记了 id、前端没有映射时，这一列会静默
 * 变空，页面上看不出「有能力的请求」与「没有能力的请求」的区别。
 */
describe("appliedFeatures", () => {
	it("输出上限被限缩的行显示对应徽标与改写明细", () => {
		const log: LogEntry = {
			request_id: "req-clamped",
			startTime: "2026-11-29T00:00:00.000Z",
			metadata: {
				applied_features: [{ id: "output_limit:clamped", detail: "max_tokens: 384000 → 131072" }],
			},
		};

		const [badge] = appliedFeatures(log);
		expect(badge?.label).toBe("Output limit clamped");
		expect(appliedFeatureTooltip(badge!)).toContain("max_tokens: 384000 → 131072");
	});

	it("订阅账号行显示订阅徽标、完整账号名并排在最前", () => {
		const log: LogEntry = {
			request_id: "req-subscription",
			startTime: "2026-12-10T00:00:00.000Z",
			metadata: {
				applied_features: [
					{ id: "privacy", count: 1, detail: "EMAIL×1" },
					{ id: "subscription_account", detail: "commandcode/owner-with-a-very-long-name@example.com" },
				],
			},
		};

		const badges = appliedFeatures(log);
		expect(badges[0]?.id).toBe("subscription_account");
		expect(badges[0]?.label).toBe("Subscription account");
		// detail 保留后端完整展示名（含供应商前缀）供气泡核对；列内只显示账号名本身。
		expect(badges[0]?.detail).toBe("commandcode/owner-with-a-very-long-name@example.com");
		expect(badges[0]?.inlineText).toBe("owner-with-a-very-long-name@example.com");
		expect(appliedFeatureTooltip(badges[0]!)).toContain("owner-with-a-very-long-name@example.com");
	});

	it("订阅账号列内文本只去掉第一段供应商前缀，账号本身含斜杠时不误删", () => {
		expect(subscriptionAccountInlineText("opencode-go/owner@example.com")).toBe("owner@example.com");
		expect(subscriptionAccountInlineText("codex/team/owner.json")).toBe("team/owner.json");
		expect(subscriptionAccountInlineText("owner@example.com")).toBe("owner@example.com");
	});

	it("关闭思考被改写的行显示对应徽标与目标强度", () => {
		const log: LogEntry = {
			request_id: "req-disabled-effort",
			startTime: "2026-12-07T00:00:00.000Z",
			metadata: {
				applied_features: [{ id: "reasoning_effort:disabled", detail: "low" }],
			},
		};

		const [badge] = appliedFeatures(log);
		expect(badge?.label).toBe("Reasoning effort when disabled");
		expect(appliedFeatureTooltip(badge!)).toContain("low");
	});
});
