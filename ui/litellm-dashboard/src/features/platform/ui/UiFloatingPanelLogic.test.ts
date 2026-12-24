import { describe, expect, it } from "vitest";
import { computeFloatingPanelPosition, type FloatingAnchorRect } from "./UiFloatingPanelLogic";

const anchor: FloatingAnchorRect = { left: 40, top: 80, right: 60, bottom: 100 };

describe("computeFloatingPanelPosition", () => {
	it("默认模式向下放不下时翻到触发器上方", () => {
		const position = computeFloatingPanelPosition(anchor, { width: 288, height: 400 }, { width: 1000, height: 300 });
		// 下方放不下（100+8+400 > 300-8），应抬到 anchor.top 上方。
		expect(position.top).toBeLessThan(anchor.top);
		expect(position.maxHeight).toBeUndefined();
	});

	it("默认模式下方放得下时贴在触发器下方", () => {
		const position = computeFloatingPanelPosition(anchor, { width: 288, height: 100 }, { width: 1000, height: 800 });
		expect(position.top).toBe(anchor.bottom + 8);
	});

	it("fill 模式顶端固定贴住触发器下边缘，并给出撑满到视口底部的高度", () => {
		const viewport = { width: 1000, height: 800 };
		const position = computeFloatingPanelPosition(anchor, { width: 288, height: 2000 }, viewport, { fill: true, gap: 6, margin: 8 });
		// 顶端不随内容多少变化，始终贴住触发器。
		expect(position.top).toBe(anchor.bottom + 6);
		// 高度取到视口底部留 margin 为止。
		expect(position.maxHeight).toBe(viewport.height - 8 - (anchor.bottom + 6));
	});

	it("fill 模式下方空间不足时仍保持向下，加载更多选项不改变定位", () => {
		const viewport = { width: 1000, height: 200 };
		const position = computeFloatingPanelPosition(anchor, { width: 288, height: 120 }, viewport, { fill: true, gap: 6, margin: 8 });
		expect(position.top).toBe(anchor.bottom + 6);
		expect(position.maxHeight).toBe(86);
		expect(computeFloatingPanelPosition(anchor, { width: 288, height: 3000 }, viewport, { fill: true, gap: 6, margin: 8 })).toEqual(
			position,
		);
	});

	it("左右位置被夹在视口内", () => {
		const wide = { left: 900, top: 80, right: 920, bottom: 100 };
		const position = computeFloatingPanelPosition(wide, { width: 288, height: 100 }, { width: 1000, height: 800 });
		expect(position.left).toBeLessThanOrEqual(1000 - 288 - 8);
	});
});
