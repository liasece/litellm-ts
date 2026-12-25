import type { DeploymentCooldownSnapshot } from "./Router";
import type { Deployment } from "../types/router";
/**
 * Router 部署访问器抽象。
 * 允许测试用最简实现注入；主流程用 container.router.getDeployments()。
 */
export interface RouterDeploymentsAccessor {
	/** 返回 Router 当前持有的所有 deployments */
	getDeployments(): Deployment[];
	/** 可选：返回当前 fallback 配置（Router.getFallbacks）；缺省时 /v2/model/info 注入空 fallbacks */
	getFallbacks?(): Record<string, string[]>;
	/** 可选：返回当前活跃的 deployment 冷却（Router.getActiveCooldownSnapshots）；缺省时不注入冷却 */
	getActiveCooldownSnapshots?(): Promise<ReadonlyMap<string, DeploymentCooldownSnapshot>>;
}
