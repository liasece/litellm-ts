import { Router } from "./Router";
import { RoutingStrategyName, type Deployment } from "../types/router";

function deployment(): Deployment {
	return {
		model_name: "target",
		litellm_params: { model: "openai/target", api_key: "test-provider-secret" },
		model_info: { id: "target-deployment" },
	};
}

function router(): Router {
	return new Router({
		model_list: [deployment()],
		routing_strategy: RoutingStrategyName.SimpleShuffle,
		num_retries: 0,
		model_group_alias: {
			"limited-alias": { targets: ["target"], max_parallel_requests: 1 },
		},
	});
}

describe("model group alias concurrency", () => {
	it("blocks a second request on the same alias until the first releases, FIFO", async () => {
		const instance = router();
		const first = await instance.acquireAliasConcurrency("limited-alias");
		let secondGranted = false;
		const second = instance.acquireAliasConcurrency("limited-alias").then((release) => {
			secondGranted = true;
			return release;
		});
		let thirdGranted = false;
		const third = instance.acquireAliasConcurrency("limited-alias").then((release) => {
			thirdGranted = true;
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondGranted).toBe(false);

		first();
		const secondRelease = await second;
		expect(secondGranted).toBe(true);
		expect(thirdGranted).toBe(false);
		secondRelease();
		const thirdRelease = await third;
		expect(thirdGranted).toBe(true);
		thirdRelease();
	});

	it("leaves aliases without a limit and plain model names unrestricted", async () => {
		const instance = new Router({
			model_list: [deployment()],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
			model_group_alias: { "unlimited-alias": { targets: ["target"] } },
		});
		const first = await instance.acquireAliasConcurrency("unlimited-alias");
		const second = await instance.acquireAliasConcurrency("unlimited-alias");
		const model = await instance.acquireAliasConcurrency("target");
		first();
		second();
		model();
	});

	it("shares one limit across all public names of the same alias record", async () => {
		const instance = new Router({
			model_list: [deployment()],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
			model_group_alias: {
				"limited-alias": { targets: ["target"], names: ["limited-extra"], max_parallel_requests: 1 },
			},
		});
		const first = await instance.acquireAliasConcurrency("limited-alias");
		let extraGranted = false;
		const extra = instance.acquireAliasConcurrency("limited-extra").then((release) => {
			extraGranted = true;
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(extraGranted).toBe(false);
		first();
		const releaseExtra = await extra;
		expect(extraGranted).toBe(true);
		releaseExtra();
	});
});

describe("live concurrency limit updates", () => {
	it("applies an alias limit edit to requests already queued in the shared gate", async () => {
		const instance = router();
		const first = await instance.acquireAliasConcurrency("limited-alias");
		let secondGranted = false;
		const second = instance.acquireAliasConcurrency("limited-alias").then((release) => {
			secondGranted = true;
			return release;
		});
		let thirdGranted = false;
		const third = instance.acquireAliasConcurrency("limited-alias").then((release) => {
			thirdGranted = true;
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondGranted).toBe(false);

		instance.updateSettings({
			model_group_alias: { "limited-alias": { targets: ["target"], max_parallel_requests: 2 } },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondGranted).toBe(true);
		expect(thirdGranted).toBe(false);

		instance.updateSettings({
			model_group_alias: { "limited-alias": { targets: ["target"], max_parallel_requests: null } },
		});
		const secondRelease = await second;
		const thirdRelease = await third;
		expect(thirdGranted).toBe(true);
		first();
		secondRelease();
		thirdRelease();
	});

	it("applies a deployment limit edit to requests waiting on the deployment", async () => {
		const limited = deployment();
		limited.litellm_params["max_parallel_requests"] = 1;
		const instance = new Router({
			model_list: [limited],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const first = await instance.acquireActiveRequestSlot(limited);
		let secondGranted = false;
		const second = instance.acquireActiveRequestSlot(limited).then((release) => {
			secondGranted = true;
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondGranted).toBe(false);

		// 模型设置保存后 ModelManagementEndpoint 会调用 upsertDeployment；同为 id 的替换
		// 必须把新上限同步到已有队列，而不是等正在等待的旧快照自行释放。
		expect(
			instance.upsertDeployment({
				...limited,
				litellm_params: { ...limited.litellm_params, max_parallel_requests: 2 },
			}),
		).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondGranted).toBe(true);
		const secondRelease = await second;
		first();
		secondRelease();
	});

	it("a new runtime snapshot reconciles limits for an existing waiter", async () => {
		const instance = router();
		const first = await instance.acquireAliasConcurrency("limited-alias");
		let secondGranted = false;
		const second = instance.acquireAliasConcurrency("limited-alias").then((release) => {
			secondGranted = true;
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondGranted).toBe(false);

		instance.createRuntimeSnapshot(
			[deployment()],
			{ model_group_alias: { "limited-alias": { targets: ["target"], max_parallel_requests: 2 } } },
			undefined,
			1,
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondGranted).toBe(true);
		const secondRelease = await second;
		first();
		secondRelease();
	});
});
