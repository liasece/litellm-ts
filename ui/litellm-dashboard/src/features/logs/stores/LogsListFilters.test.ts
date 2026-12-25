import { describe, expect, it } from "vitest";
import { logColumnPatch } from "../logic/LogsFilterLogic";
import { logsQuery } from "../logic/LogsQueryLogic";
import { createLogsListStore } from "./LogsListStore";

const scope = () => ({ userId: "u", role: "Admin" });
const models = [
	{ key: "Model", value: "A" },
	{ key: "Model", value: "B" },
];
const failure = [
	{ key: "Status", value: "failure" },
	{ key: "Error Code", value: "429" },
	{ key: "Error Message", value: "quota" },
];

describe("日志列表表头筛选", () => {
	it("跨页请求失败保留当前页和详情，再次导航可成功", async () => {
		let failed = true;
		const list = createLogsListStore({
			scope,
			api: {
				list: async (params) => {
					const page = Number(params.get("page"));
					if (page === 2 && failed) throw new Error("offline");
					return {
						page,
						page_size: 2,
						total_pages: 2,
						total: 3,
						data: (page === 1 ? ["a", "b"] : ["c"]).map((request_id) => ({ request_id, startTime: "2026-01-01T00:00:00Z" })),
					};
				},
			},
		});
		try {
			await list.refresh();
			list.setSelectedRequestId("b");
			expect(await list.navigateLog(1)).toBeNull();
			expect(list.state.currentPage).toBe(1);
			expect(list.state.selectedRequestId).toBe("b");
			failed = false;
			expect((await list.navigateLog(1))?.request_id).toBe("c");
			expect(list.state.currentPage).toBe(2);
		} finally {
			list.dispose();
		}
	});
	it("跨列组合与顺序无关，清除模型不影响失败条件", () => {
		for (const columns of [
			[models, failure],
			[failure, models],
		]) {
			let url = new URLSearchParams();
			const list = createLogsListStore({
				scope,
				writeUrl: (value) => {
					url = value;
				},
			});
			try {
				for (const entries of columns) list.applyFilters(logColumnPatch(entries));
				for (const params of [url, logsQuery(list.state, scope())]) {
					expect(params.getAll("model_id")).toEqual(["A", "B"]);
					expect(params.get("status_filter")).toBe("failure");
					expect(params.get("error_code")).toBe("429");
				}
				list.applyFilters(logColumnPatch([{ key: "Model", value: "" }]));
				expect(url.has("model_id")).toBe(false);
				expect(url.get("error_code")).toBe("429");
			} finally {
				list.dispose();
			}
		}
	});
	it("工具栏或标签移除状态后，隐藏错误条件不会跟随下一次查询", () => {
		const list = createLogsListStore({ scope, search: "?status_filter=failure&error_code=429&error_message=quota" });
		try {
			list.applyFilters({ Status: "aborted" });
			expect(logsQuery(list.state, scope()).get("error_message")).toBe("quota");
			list.applyFilters({ Status: "" });
			list.applyFilters({ Status: "failure" });
			expect(logsQuery(list.state, scope()).has("error_message")).toBe(false);
			expect(logsQuery(list.state, scope()).has("error_code")).toBe(false);
			list.restoreUrl("?status_filter=success&error_code=429&model_id=A&model_id=A");
			const query = logsQuery(list.state, scope());
			expect(query.has("error_code")).toBe(false);
			expect(query.getAll("model_id")).toEqual(["A"]);
		} finally {
			list.dispose();
		}
	});
});
