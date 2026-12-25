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

	it("键盘弹出后跟随被平移的可见区域，候选列表不能伸到键盘下方", () => {
		const viewport = { left: 40, top: 180, width: 320, height: 250 };
		const placed = computeFloatingPanelPosition(anchor, { width: 288, height: 400 }, viewport, { fill: true });
		expect(placed.top).toBeGreaterThanOrEqual(viewport.top);
		expect(placed.left).toBeGreaterThanOrEqual(viewport.left);
		expect(placed.top + (placed.maxHeight ?? 0)).toBeLessThanOrEqual(viewport.top + viewport.height);
		expect(placed.maxHeight).toBeGreaterThan(0);
	});
	it("表头已被键盘遮住时仍展示输入框和至少一行候选", () => {
		const viewport = { width: 320, height: 330 };
		const placed = computeFloatingPanelPosition({ ...anchor, top: 360, bottom: 392 }, { width: 288, height: 480 }, viewport, {
			fill: true,
			minHeight: 200,
		});
		expect(placed.maxHeight).toBeGreaterThanOrEqual(200);
		expect(placed.top + (placed.maxHeight ?? 0)).toBeLessThanOrEqual(viewport.height);
	});
	it("左右位置被夹在视口内", () => {
		const wide = { left: 900, top: 80, right: 920, bottom: 100 };
		const position = computeFloatingPanelPosition(wide, { width: 288, height: 100 }, { width: 1000, height: 800 });
		expect(position.left).toBeLessThanOrEqual(1000 - 288 - 8);
	});
});
