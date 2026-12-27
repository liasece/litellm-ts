import type { FallbackPlanEntry } from "./FallbackHandler";

/**
 * 每个请求持有一份候选计划。重试不消耗换组预算；进入一个已解析模型组才计一次，
 * 即使该组正在冷却。流内失败和嵌套回退共享进度，外层恢复执行时不能重播内层尝试过的目标。
 */
export class RequestFallbackPlan {
	private readonly _visited = new Set<string>();
	/** 账号暂不可选时先在同组重选。不同入口名也不能再选中这次已排除的部署。 */
	readonly excludedDeployments = new Set<string>();
	private _entries?: readonly FallbackPlanEntry[];

	constructor(
		private readonly _limit: number,
		private readonly _load: () => readonly FallbackPlanEntry[],
		private readonly _onSwitch: () => void,
	) {}

	/** 已访问的实际模型组，包括首选组，不重复计算入口别名。 */
	get attempted(): ReadonlySet<string> {
		return this._visited;
	}

	/**
	 * @param model - 本次已解析的模型组
	 */
	visit(model: string): void {
		this._visited.add(model);
	}

	private _plan(): readonly FallbackPlanEntry[] {
		return (this._entries ??= this._load());
	}

	/**
	 * 专用候选优先，但不能丢掉原计划中仍然可用的其他目标。
	 * @param entries - 上下文或内容策略错误附加的有序候选
	 */
	prefer(entries: readonly FallbackPlanEntry[]): void {
		if (entries.length > 0) {
			const unique = new Map<string, FallbackPlanEntry>();
			for (const entry of [...entries, ...this._plan()]) {
				if (!unique.has(entry.resolvedModel)) {
					unique.set(entry.resolvedModel, entry);
				}
			}
			this._entries = [...unique.values()];
		}
	}

	/** 只读预览，供恢复探测和重试共用，不修改会话亲和。 */
	remaining(): readonly FallbackPlanEntry[] {
		const budget = this._limit - this._visited.size;
		if (budget <= 0) {
			return [];
		}
		return this._plan()
			.filter((entry) => !this._visited.has(entry.resolvedModel))
			.slice(0, budget);
	}

	/** 取出候选时立即占用预算。即使下一跳在建连前失败，也不能再次返回同一候选。 */
	next(): FallbackPlanEntry | null {
		const next = this.remaining()[0];
		if (!next) {
			return null;
		}
		this.visit(next.resolvedModel);
		this._onSwitch();
		return next;
	}

	/** 终止原因与真实尝试使用同一跳数边界。 */
	exhaustedReason(): "no_fallback_plan" | "max_fallbacks" | "all_candidates_attempted" {
		const plan = this._plan();
		if (plan.length === 0) {
			return "no_fallback_plan";
		}
		return plan.some((entry) => !this._visited.has(entry.resolvedModel)) ? "max_fallbacks" : "all_candidates_attempted";
	}
}

/** 端点共用的路由能力。仅旧调用方缺少完整计划时才读取单步接口。 */
interface PlanSource {
	readonly maxFallbacks: number;
	resolveModelGroupWithTrace?(model: string): FallbackPlanEntry;
	getFallbackPlan?(model: string, limit: number): FallbackPlanEntry[];
	getNextFallbackWithTrace?(model: string, index: number): FallbackPlanEntry | null;
	getNextFallback(model: string, index: number): string | null;
	forgetSessionAliasAffinity?(): void;
}

/**
 * 端点和 Router 使用相同的预算与去重规则。旧路由实现只暴露单步查找，按深度优先补齐候选。
 * @param source - 路由实现
 * @param model - 原始入口名
 */
export function endpointFallbackPlan(source: PlanSource, model: string): RequestFallbackPlan {
	const limit = source.maxFallbacks ?? 5;
	const load = () => {
		if (source.getFallbackPlan) {
			return source.getFallbackPlan(model, limit);
		}
		const entries: FallbackPlanEntry[] = [];
		const seen = new Set([model]);
		const visit = (name: string): void => {
			for (let index = 0; index < limit && entries.length < limit; index++) {
				const traced = source.getNextFallbackWithTrace?.(name, index);
				const target = traced?.resolvedModel ?? source.getNextFallback?.(name, index);
				if (!target || seen.has(target)) {
					break;
				}
				seen.add(target);
				entries.push(
					traced ??
						source.resolveModelGroupWithTrace?.(target) ?? {
							inputModel: target,
							resolvedModel: target,
							resolutionPath: [target],
						},
				);
				visit(target);
			}
		};
		visit(model);
		return entries;
	};
	return new RequestFallbackPlan(limit, load, () => source.forgetSessionAliasAffinity?.());
}
