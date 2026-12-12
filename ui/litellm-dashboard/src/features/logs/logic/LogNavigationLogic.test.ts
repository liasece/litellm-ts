import { describe, expect, it } from "vitest";
import { filteredLogPosition, planLogStep } from "./LogNavigationLogic";
import type { LogEntry } from "../support/LogsModels";

const row = (id: string): LogEntry => ({ request_id: id }) as LogEntry;
const page = ["a", "b", "c"].map(row);

describe("planLogStep 在当前筛选结果内切换", () => {
	it("同页内有相邻行就地切换，不惊动分页", () => {
		expect(planLogStep(page, "a", 1, 1, 5)).toEqual({ row: page[1], page: null, blocked: false });
		expect(planLogStep(page, "b", -1, 3, 5)).toEqual({ row: page[0], page: null, blocked: false });
	});

	it("走到页边缘时换到相邻页，而不是停在原地", () => {
		// 停在页边界会让 J/K 在第一页最后一行之后突然没反应，读者会以为筛选把后面的行吃掉了。
		expect(planLogStep(page, "c", 1, 1, 5)).toEqual({ row: null, page: 2, blocked: false });
		expect(planLogStep(page, "a", -1, 3, 5)).toEqual({ row: null, page: 2, blocked: false });
	});

	it("结果集两端都算阻塞，不再翻页", () => {
		expect(planLogStep(page, "a", -1, 1, 5)).toEqual({ row: null, page: null, blocked: true });
		expect(planLogStep(page, "c", 1, 5, 5)).toEqual({ row: null, page: null, blocked: true });
	});

	it("当前行不在这一页时按页序取边缘，切换仍有起点", () => {
		// 深链接直接打开一条不在当前页的行时，不能因为找不到索引就整个导航失效。
		expect(planLogStep(page, "elsewhere", 1, 2, 5)).toEqual({ row: null, page: 3, blocked: false });
		expect(planLogStep(page, "elsewhere", -1, 2, 5)).toEqual({ row: null, page: 1, blocked: false });
	});

	it("没有选中行时不切换", () => {
		expect(planLogStep(page, "", 1, 1, 5)).toEqual({ row: null, page: null, blocked: true });
	});

	it("只有一页时两端都阻塞", () => {
		expect(planLogStep(page, "a", -1, 1, 1)).toEqual({ row: null, page: null, blocked: true });
		expect(planLogStep(page, "c", 1, 1, 1)).toEqual({ row: null, page: null, blocked: true });
	});
});

describe("filteredLogPosition 换算筛选结果中的序号", () => {
	it("把已过页数计入序号，第二页第一行不再是 1", () => {
		expect(filteredLogPosition(page, "a", 2, 100, 3_400)).toEqual({ index: 101, total: 3_400 });
		expect(filteredLogPosition(page, "c", 2, 100, 3_400)).toEqual({ index: 103, total: 3_400 });
	});

	it("深链接打开的行不在当前页时不猜位置", () => {
		expect(filteredLogPosition(page, "elsewhere", 2, 100, 3_400)).toBeNull();
		expect(filteredLogPosition(page, "", 1, 100, 3_400)).toBeNull();
	});
});
