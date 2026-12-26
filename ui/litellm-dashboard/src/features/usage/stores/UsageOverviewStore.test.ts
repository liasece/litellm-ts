import { describe, expect, it, vi } from "vitest";
import { emptyUsageMetadata } from "../logic/UsageOverviewLogic";
import type { UsageDetailResponse, UsageInsightsApi, UsageQuery, UsageSummaryResponse } from "../support/UsageModels";
import { createUsageOverviewStore } from "./UsageOverviewStore";

const query: UsageQuery = { entity: "global", from: new Date(2026, 0, 1), to: new Date(2026, 0, 7), selected: [] };
const summary: UsageSummaryResponse = {
	view: "summary",
	results: [],
	dimensions: { models: [], model_groups: [], providers: [], api_keys: [], mcp_servers: [], endpoints: [], entities: [] },
	metadata: emptyUsageMetadata(),
};
const models: UsageDetailResponse = { view: "models", results: [], items: [], metadata: { ...emptyUsageMetadata(), total_count: 0 } };

describe("用量分区读取", () => {
	it("费用页汇总失败时趋势图仍能到达，切到模型再回费用页只补失败的汇总", async () => {
		const api = {
			summary: vi.fn<UsageInsightsApi["summary"]>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(summary),
			detail: vi.fn<UsageInsightsApi["detail"]>().mockResolvedValue(models),
			full: vi.fn<UsageInsightsApi["full"]>(),
		};
		const store = createUsageOverviewStore(api);
		const initial = store.loadSection(query, "models", true);
		expect(api.summary).toHaveBeenCalledTimes(1);
		expect(api.detail).toHaveBeenCalledTimes(1);
		await initial;
		expect(store.state.details.models).toEqual(models);
		expect(store.state.summaryError).toBe("offline");
		await store.loadSection(query, "models", false);
		expect(api.summary).toHaveBeenCalledTimes(1);
		await store.loadSection(query, "models", true);
		expect(api.detail).toHaveBeenCalledTimes(1);
		expect(store.state.summaryError).toBeNull();
		expect(store.state.summary).toEqual(summary);
	});
	it("直达活动页只取明细，切换用户中断旧分页，迟到的响应不能混入当前结果", async () => {
		let resolve!: (value: UsageDetailResponse) => void;
		const pending = new Promise<UsageDetailResponse>((done) => {
			resolve = done;
		});
		const api = {
			summary: vi.fn<UsageInsightsApi["summary"]>(),
			detail: vi.fn<UsageInsightsApi["detail"]>().mockReturnValueOnce(pending).mockResolvedValue(models),
			full: vi.fn<UsageInsightsApi["full"]>(),
		};
		const store = createUsageOverviewStore(api);
		const initial = store.loadSection(query, "models", false);
		await store.loadSection({ ...query, selected: ["another"] }, "models", false);
		expect(api.detail.mock.calls[0][3]?.aborted).toBe(true);
		resolve({ ...models, metadata: { ...models.metadata, has_more: true, total_count: 200 } });
		await initial;
		expect(api.summary).not.toHaveBeenCalled();
		expect(api.detail).toHaveBeenCalledTimes(2);
		expect(store.state.details.models).toEqual(models);
	});
});
