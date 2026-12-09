import { describe, expect, it } from "vitest";
import { aliasTargetDisplay } from "./AliasTargetDisplayLogic";

/**
 * Resolution 列的并排判定。
 *
 * 修复前列表对所有规则都按「首项目标 + then ②③ 序号候选」渲染，balanced 的记录看上去
 * 和 ordered 一样有固定派发顺序；这里守住「只有 ordered 才画序号，分摊规则并排」这条契约。
 */
describe("alias resolution target display", () => {
	it("keeps ordered aliases as a fixed sequence", () => {
		const targets = ["upstream-a", "upstream-b"];
		expect(aliasTargetDisplay({ targets }, targets, false)).toMatchObject({ parallel: false });
		// 未声明 allocation 的旧写法（字符串、数组、model）都回到 ordered。
		expect(aliasTargetDisplay(targets, targets, false).parallel).toBe(false);
		expect(aliasTargetDisplay(["a", "b"], ["a", "b"], false).parallel).toBe(false);
		expect(aliasTargetDisplay({ model: "a" }, ["a"], false).parallel).toBe(false);
	});

	it("shows balanced and least-recently-used targets side by side", () => {
		const targets = ["upstream-a", "upstream-b"];
		expect(aliasTargetDisplay({ targets, allocation: "balanced" }, targets, false).parallel).toBe(true);
		expect(aliasTargetDisplay({ targets, allocation: "least-recently-used" }, targets, false).parallel).toBe(true);
	});

	it("keeps declared order inside a parallel group", () => {
		// 并排只说明「没有固定顺序」，列表仍按配置顺序列出目标，保存时不改写顺序。
		const targets = ["upstream-b", "upstream-a"];
		expect(aliasTargetDisplay({ targets, allocation: "balanced" }, targets, false)).toEqual({
			targets: ["upstream-b", "upstream-a"],
			parallel: true,
		});
	});

	it("falls back to the ordered reading when a daily window is configured", () => {
		// 时段命中时后端按时间选目标、不做分摊，界面不能承诺运行期不存在的分摊。
		const targets = ["day-a", "night-b"];
		const scheduled = {
			targets,
			allocation: "balanced" as const,
			timezone: "Asia/Shanghai",
			schedule: [{ start: "08:00", end: "20:00", model: "day-a" }],
		};
		expect(aliasTargetDisplay(scheduled, targets, true).parallel).toBe(false);
	});

	it("does not claim an order that does not exist for a single target", () => {
		// 单目标没有分摊意义，ordered 的「首项」表达和并排都无从区分。
		const targets = ["only-a"];
		expect(aliasTargetDisplay({ targets, allocation: "balanced" }, targets, false).parallel).toBe(false);
	});
});
