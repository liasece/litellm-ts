import { Router } from "./Router";
import { mkDeployment, errorResponse, okResponse } from "./RouterTestHelpers";
import { RoutingStrategyName, type RouterConfig } from "../types/router";
import { getResultModelResolutionMetadata } from "./ModelResolutionTrace";
import { RecoveryPendingError } from "../core/api/ProviderErrorPriority";

const messages = [{ role: "user", content: "test" }];
function makeRouter(settings: Partial<RouterConfig> = {}) {
	return new Router({
		model_list: ["a", "b", "c", "d"].map((name) => mkDeployment(name, "openai/" + name)),
		num_retries: 0,
		routing_strategy: RoutingStrategyName.SimpleShuffle,
		...settings,
	});
}
function sendSequence(...responses: Response[]) {
	const models: string[] = [];
	jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
		models.push(JSON.parse(String(init?.body)).model);
		return responses.shift() ?? errorResponse(500);
	});
	return models;
}
const success = () => okResponse({ choices: [{ message: { role: "assistant", content: "ready" } }] });
afterEach(() => jest.restoreAllMocks());
describe("回退候选的执行与日志一致", () => {
	it("入口别名的首选组也出现在显式后备中时，只请求一次且不挤掉最后一跳", async () => {
		const router = makeRouter({
			model_group_alias: { entry: "a", same: "a" },
			fallbacks: [{ entry: ["same", "b"] }],
			max_fallbacks: 2,
		});
		const models = sendSequence(errorResponse(400), success());
		const result = await router.completion("entry", messages);
		expect(models).toEqual(["a", "b"]);
		expect(result._fallbackModels).toEqual(["entry", "b"]);
	});
	it("达到跳数上限时不生成虚假的跳转，也不把冷却变成未知的 500", async () => {
		const router = makeRouter({ fallbacks: [{ a: ["b"] }], max_fallbacks: 1 });
		router.markFailed("a");
		const failure = await router.completion("a", messages).catch((error: Error) => error);
		expect(failure).toMatchObject({ status_code: 429 });
		expect(getResultModelResolutionMetadata(failure as Record<string, unknown>).routingTrace ?? []).toHaveLength(0);
	});
	it("后备全在冷却时保留上一次真实拒绝", async () => {
		const router = makeRouter({ fallbacks: [{ a: ["b", "c"] }] });
		router.markFailed("b");
		router.markFailed("c");
		const models = sendSequence(errorResponse(503, { error: { message: "overloaded" } }));
		await expect(router.completion("a", messages)).rejects.toMatchObject({
			status_code: 503,
			message: expect.stringContaining("overloaded"),
		});
		expect(models).toEqual(["a"]);
	});
	it("上下文专用后备中有冷却、重复和环时，继续尝试同级其他目标", async () => {
		const router = makeRouter({ context_window_fallbacks: { a: ["b", "a", "c"] }, fallbacks: [{ a: ["d"] }] });
		router.markFailed("b");
		const models = sendSequence(errorResponse(400, { error: { message: "context_length_exceeded" } }), success());
		const result = await router.completion("a", messages);
		expect(models).toEqual(["a", "c"]);
		expect(result._fallbackModels).toEqual(["a", "b", "c"]);
	});
	it("账号等待探测时同组还有部署可接手，不消耗额外换组预算或保留本地请求名额", async () => {
		const group = ["a", "b"].map((name) => mkDeployment("group", "openai/" + name, { model_info: { id: name } }));
		const router = makeRouter({ model_list: group, max_fallbacks: 1 });
		const attempts: string[] = [];
		jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
			const model = JSON.parse(String(init?.body)).model;
			attempts.push(model);
			if (attempts.length === 1) {
				throw new RecoveryPendingError(model);
			}
			return success();
		});
		const result = await router.completion("group", messages);
		expect(attempts.sort()).toEqual(["a", "b"]);
		expect(result._fallbackDepth).toBe(0);
		expect(router.getActiveRequestCount()).toBe(0);
	});
	it("等待账号探测的本地 429 不覆盖上游错误，也不作为部署失败触发冷却", async () => {
		const router = makeRouter({ fallbacks: [{ a: ["b"] }], allowed_fails: 0 });
		jest.spyOn(global, "fetch").mockResolvedValueOnce(errorResponse(503)).mockRejectedValueOnce(new RecoveryPendingError("b"));
		await expect(router.completion("a", messages)).rejects.toMatchObject({ status_code: 503 });
		expect(router.getAvailableDeployment("b")).not.toBeNull();
	});
});
