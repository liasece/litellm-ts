/**
 * Router 模型组缓存测试
 *
 * 拆分自 Router.test.ts：
 *   - DIFF-ROUTER-EDGE-01: countSameGroupDeployments model_info.model_name 别名
 *   - DIFF-008: model_group_info 缓存
 *
 * DIFF-T18: 测试通过 RouterTestDelegates 访问原 _xxx helper 逻辑，不再依赖 Router 私有方法。
 */
import type { Deployment } from "../types/router";
import { mkDeployment } from "./RouterTestHelpers";
import { countSameGroupDeploymentsDelegate, getDeploymentKeyDelegate } from "./RouterTestDelegates";

describe("Router model group cache", () => {
	describe("DIFF-ROUTER-EDGE-01: countSameGroupDeployments model_info.model_name 别名", () => {
		it("deployment 有 model_info.model_name 别名时按别名分组", () => {
			const dep1 = mkDeployment("gpt-4-actual-1", "gpt-4");
			const dep2 = mkDeployment("gpt-4-actual-2", "gpt-4");
			(dep1.model_info as unknown as { model_name: string }).model_name = "gpt-4-group";
			(dep2.model_info as unknown as { model_name: string }).model_name = "gpt-4-group";
			const deployments = [dep1, dep2];
			const count = countSameGroupDeploymentsDelegate(dep1, deployments);
			expect(count).toBe(2);
		});

		it("无 model_info.model_name 时回退到 deployment.model_name", () => {
			const deployments = [mkDeployment("gpt-4"), mkDeployment("gpt-4-other")];
			const count = countSameGroupDeploymentsDelegate(deployments[0]!, deployments);
			expect(count).toBe(1);
		});
	});
	describe("DIFF-008: model_group_info 缓存（PY test_cached_get_model_group_info）", () => {
		it("缓存 hit 后多次 countSameGroupDeployments 返回一致", () => {
			const deployments = [mkDeployment("gpt-4", "gpt-4"), mkDeployment("gpt-4-b", "gpt-4"), mkDeployment("gpt-3.5", "gpt-3.5")];
			const dep = deployments[0]!;
			const count1 = countSameGroupDeploymentsDelegate(dep, deployments);
			expect(count1).toBe(1);
			const count2 = countSameGroupDeploymentsDelegate(dep, deployments);
			expect(count2).toBe(1);
		});
	});
	it("getDeploymentKey 回退：model_info.id 缺省时使用 model_name", () => {
		const depNoId: Deployment = {
			model_name: "no-id-model",
			litellm_params: { model: "gpt-4", api_key: "k" },
			model_info: {},
		};
		const key = getDeploymentKeyDelegate(depNoId);
		expect(key).toBe("no-id-model");
	});
});
