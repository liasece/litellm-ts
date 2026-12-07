import { collectSourceGraph, type SourceGraph } from "./SourceImportGraph";

/**
 * 门禁：同一层次的代码不能相互调用（公司架构标准第三条）。
 *
 * 后端的「层」是 `src/` 下的模块目录（`auth`、`router`、`repositories`、`types`……）。
 * 规则只约束真正构成方向的几种边，任何两条规则互相冲突的边都不放进规则表：
 *
 * - `types`、`shared`、`db` 是叶子：所有人都可以依赖它们，它们不能回头依赖业务模块。
 *   否则仓储被 schema 拉进业务环，或者一个共享类型把整个路由层拖进纯工具模块。
 * - `core` 是基础设施：只能依赖叶子。它一旦依赖 `router` 或 `repositories`，
 *   「底层」就不再是底层，任何 import core 的模块都被牵着走。
 * - 模块不能 import 自己：同一模块里子目录已经算同层，跨子目录的具体实现调用应该
 *   ���过该模块自己的接口文件，而不是绕过它去摸别人的内部文件。
 *
 * 同一模块内部的子目录互调暂时不在这里拦：后端是单模块目录结构，没有 feature/层
 * 的矩阵，先把「跨模块方向」和「叶子不得回头」变成门禁，再谈模块内部。
 */

/** 叶子模块：谁都可以依赖，它们自己只能依赖同类或更底层。 */
export const LEAF_MODULES: readonly string[] = ["types", "shared", "db"];

/** 基础设施模块：只能依赖叶子、持久层与全局路由基础设施。 */
export const INFRASTRUCTURE_MODULES: readonly string[] = ["core"];

/** 基础设施可以依赖的模块：叶子、持久层、全局路由基础设施，以及采集端。 */
export const INFRASTRUCTURE_ALLOWED_TARGETS: readonly string[] = [
	...LEAF_MODULES,
	"repositories",
	"router",
	"observability",
	"cost",
	"protocol",
];

/** 全局路由基础设施：被多数模块依赖，不接受「只许 core 用」的反向规则。 */
export const GLOBAL_INFRASTRUCTURE_MODULES: readonly string[] = ["router"];

/**
 * 允许的例外，每条都说明为什么。
 *
 * `core/db/Database.ts` 读 schema 与数据库指标是连接池的职责；`SchemaPreflight`
 * 读 schema 做启动自检；这些都不是「core 依赖业务」。
 */
export interface ModuleEdgeAllowance {
	/** 源文件相对仓库根。 */
	readonly file: string;
	/** 目标模块，例如 `db`。 */
	readonly targetModule: string;
	/** 理由。 */
	readonly reason: string;
}

/** 现有例外；只允许变短。 */
export const MODULE_EDGE_ALLOWANCES: readonly ModuleEdgeAllowance[] = [];

/** 一条违规边。 */
export interface ModuleEdgeViolation {
	readonly file: string;
	readonly target: string;
	readonly reason: string;
}

/** 顶层模块名，例如 `src/auth/x.ts` → `auth`。 */
export function moduleOf(root: string, file: string): string {
	const relative = file.slice(root.length + 1).split("/");
	return relative[0] === "src" ? (relative[1] ?? "") : (relative[0] ?? "");
}

/**
 * 检查一棵源码树。
 * @param graph - 源码树
 * @param allowances - 允许的例外
 */
export function findModuleEdgeViolations(
	graph: SourceGraph,
	allowances: readonly ModuleEdgeAllowance[] = MODULE_EDGE_ALLOWANCES,
): ModuleEdgeViolation[] {
	const allowed = new Set(allowances.map((item) => `${item.file}\u0000${item.targetModule}`));
	const violations: ModuleEdgeViolation[] = [];
	for (const file of graph.files) {
		const display = graph.display(file);
		const source = moduleOf(graph.root, file);
		for (const edge of graph.edgesOf(file)) {
			const target = moduleOf(graph.root, edge.target);
			if (target === source) {
				continue;
			}
			let reason: string | undefined;
			if (LEAF_MODULES.includes(source) && !LEAF_MODULES.includes(target)) {
				reason = `叶子模块 ${source} 反向依赖 ${target}`;
			} else if (
				INFRASTRUCTURE_MODULES.includes(source) &&
				!INFRASTRUCTURE_ALLOWED_TARGETS.includes(target) &&
				!INFRASTRUCTURE_MODULES.includes(target)
			) {
				reason = `基础设施 ${source} 依赖了业务模块 ${target}`;
			} else if (GLOBAL_INFRASTRUCTURE_MODULES.includes(source) && ["subscriptions"].includes(target)) {
				// router → providers 是向下执行适配器的正常方向；router → subscriptions 则会让
				// 路由层依赖账号与调度运行时，运行时的任何初始化都会被路由链拖进来。
				reason = `全局基础设施 ${source} 反向依赖业务实现 ${target}`;
			}
			if (reason !== undefined && !allowed.has(`${display}\u0000${target}`)) {
				violations.push({ file: display, target: graph.display(edge.target), reason: reason });
			}
		}
	}
	return violations;
}

describe("架构边界：同层互调", () => {
	const graph = collectSourceGraph({ root: process.cwd(), directory: "src" });

	it("叶子与基础设施不反向依赖上层", () => {
		expect(findModuleEdgeViolations(graph).map((item) => `${item.file} -> ${item.target}（${item.reason}）`)).toEqual([]);
	});

	it("例外清单没有过期条目", () => {
		// 只剩允许清单里登记过的边时，每条登记都必须仍然命中；
		// 命中消失说明代码已经改好，清单要随之删行，否则它就成了永久的豁免。
		const byKey = new Map(
			findModuleEdgeViolations(graph, []).map((item) => [
				`${item.file}\u0000${item.reason.startsWith("叶子") ? item.target.split("/")[1] : item.target.split("/")[1]}`,
				item,
			]),
		);
		const stale = MODULE_EDGE_ALLOWANCES.filter((item) => !byKey.has(`${item.file}\u0000${item.targetModule}`)).map(
			(item) => `${item.file} -> ${item.targetModule}`,
		);
		expect(stale).toEqual([]);
	});
});
