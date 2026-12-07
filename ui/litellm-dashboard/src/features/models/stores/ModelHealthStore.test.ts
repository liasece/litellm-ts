import { describe, expect, it, vi } from "vitest";
import { createModelHealthStore, type ModelHealthApi } from "./ModelHealthStore";
import type { ModelHealthResponse } from "../support/ModelModels";

const empty = (): ModelHealthResponse => ({ healthy_count: 0, unhealthy_count: 0, healthy_endpoints: [], unhealthy_endpoints: [] });
function api(overrides: Partial<ModelHealthApi> = {}): ModelHealthApi {
	return {
		fetchLatestHealth: async () => ({ latest_health_checks: {} }),
		checkModelHealth: async () => empty(),
		checkModelGroupHealth: async () => empty(),
		...overrides,
	};
}
describe("model health rows for aliases", () => {
	it("probes an alias by name and folds every target into one row", async () => {
		const checkModelHealth = vi.fn(async () => empty()),
			checkModelGroupHealth = vi.fn(async () => ({
				healthy_count: 1,
				unhealthy_count: 1,
				healthy_endpoints: [{ model_id: "dep-a", status: "healthy" }],
				unhealthy_endpoints: [{ model_id: "dep-b", status: "unhealthy", error: "Provider returned HTTP 503" }],
			}));
		const store = createModelHealthStore(api({ checkModelHealth, checkModelGroupHealth }));
		store.initialize(["dep-a", "dep-b", "cheap"], ["cheap"]);
		await store.one("cheap");
		// 别名没有部署 id，用 ?model_id= 探测会 404，必须走 ?model=<alias>
		expect(checkModelHealth).not.toHaveBeenCalled();
		expect(checkModelGroupHealth).toHaveBeenCalledWith("cheap");
		expect(store.state.statuses["cheap"].status).toBe("unhealthy");
		expect(store.state.statuses["cheap"].error).toContain("503");
		// 目标部署各自的行不被别名结果污染
		expect(store.state.statuses["dep-a"].status).toBe("none");
		expect(store.state.statuses["dep-b"].status).toBe("none");
	});
	it("marks an alias healthy only when every target passes", async () => {
		const store = createModelHealthStore(
			api({
				checkModelGroupHealth: async () => ({
					healthy_count: 2,
					unhealthy_count: 0,
					healthy_endpoints: [{ model_id: "dep-a" }, { model_id: "dep-b" }],
					unhealthy_endpoints: [],
				}),
			}),
		);
		store.initialize(["cheap"], ["cheap"]);
		await store.one("cheap");
		expect(store.state.statuses["cheap"]).toMatchObject({ status: "healthy", loading: false });
		expect(store.state.statuses["cheap"].lastSuccess).not.toBe("None");
	});
	it("keeps deployments on ?model_id= and leaves aliases out of the bulk check", async () => {
		const checkModelHealth = vi.fn(async (id?: string) =>
			id === undefined
				? { healthy_count: 1, unhealthy_count: 0, healthy_endpoints: [{ model_id: "dep-a" }], unhealthy_endpoints: [] }
				: { healthy_count: 1, unhealthy_count: 0, healthy_endpoints: [{ model_id: id }], unhealthy_endpoints: [] },
		);
		const checkModelGroupHealth = vi.fn(async () => empty());
		const store = createModelHealthStore(api({ checkModelHealth, checkModelGroupHealth }));
		store.initialize(["dep-a", "cheap"], ["cheap"]);
		await store.one("dep-a");
		expect(checkModelHealth).toHaveBeenCalledWith("dep-a");
		checkModelHealth.mockClear();
		await store.all();
		// 不带参数的 /health 只遍历部署，别名保持上一次结果
		expect(checkModelHealth).toHaveBeenCalledWith();
		expect(checkModelGroupHealth).not.toHaveBeenCalled();
		expect(store.state.statuses["dep-a"].status).toBe("healthy");
		expect(store.state.statuses["cheap"].status).toBe("none");
	});
	it("hydrates the alias row from the aggregate alias: snapshot", async () => {
		const store = createModelHealthStore(
			api({
				fetchLatestHealth: async () => ({
					latest_health_checks: {
						"dep-a": { status: "healthy", checked_at: "2026-12-06T08:00:00Z" },
						"alias:cheap": {
							status: "unhealthy",
							checked_at: "2026-12-06T08:00:00Z",
							error_message: "Provider returned HTTP 503",
						},
					},
				}),
			}),
		);
		store.initialize(["dep-a", "cheap"], ["cheap"]);
		await store.hydrate();
		expect(store.state.statuses["dep-a"].status).toBe("healthy");
		// 别名读 alias: 前缀的聚合条目，而不是把一个部署的结果挂到别名行上
		expect(store.state.statuses["cheap"].status).toBe("unhealthy");
		expect(store.state.statuses["cheap"].error).toContain("503");
	});
	it("surfaces an unreachable alias as unhealthy instead of a silent gap", async () => {
		const store = createModelHealthStore(
			api({
				checkModelGroupHealth: async () => {
					throw new Error("Model or alias is unreachable: stale-alias");
				},
			}),
		);
		store.initialize(["stale-alias"], ["stale-alias"]);
		await store.one("stale-alias");
		expect(store.state.statuses["stale-alias"].status).toBe("unhealthy");
		expect(store.state.statuses["stale-alias"].loading).toBe(false);
	});
});
