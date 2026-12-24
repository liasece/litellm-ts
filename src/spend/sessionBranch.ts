/**
 * 会话分支归并（P1）。
 *
 * 同一客户端会话内部可能做不同 message 列表的工作（分叉/重试/平行编辑）。消息已内容寻址
 * （LiteLLM_SpendLogBlocks），block_id 只认内容、不认顺序；一次请求的消息序列由有序块 ID
 * 数组承载。因此分支的 lineage 用有序前缀表达：head_prefix 是当前消息序列，base_prefix 是
 * 与父分支的最长公共前缀（分叉点）。
 *
 * 本模块只有纯逻辑：判定、前缀比较与块 ID 提取，不依赖数据库，可直接单测。
 * 表访问与事务性落地在 `src/repositories/SessionBranchRepository.ts`。
 */
import { spendLogBlockId } from "./SpendLogBlocks";

/** 一个既有分支的归并视图。 */
export interface SessionBranchCandidate {
	/** 分支 ID。 */
	readonly branchId: string;
	/** 该分支当前消息块序列。 */
	readonly headPrefix: readonly string[];
}

/** 一次归并要执行的动作。 */
export type SessionBranchMergePlan =
	/** 与所有分支零共享前缀：新建根分支。 */
	| { readonly kind: "create_root"; readonly headPrefix: string[] }
	/** 请求序列是某分支 head 的延续：推进该分支。 */
	| { readonly kind: "advance"; readonly branchId: string; readonly headPrefix: string[] }
	/** 有共同前缀但不在任何分支 head 的延长线上：以公共前缀为分叉点新建子分支。 */
	| {
			readonly kind: "fork";
			readonly parentBranchId: string;
			readonly basePrefix: string[];
			readonly headPrefix: string[];
	  };

/**
 * 把消息列表转成有序块 ID；非消息体（非数组且无 messages 数组）返回 null，表示不分支。
 * @param messages
 */
export function toOrderedBlockIds(messages: unknown): string[] | null {
	let arr: unknown[] | null = null;
	if (Array.isArray(messages)) {
		arr = messages;
	} else if (messages !== null && typeof messages === "object" && Array.isArray((messages as { messages?: unknown }).messages)) {
		arr = (messages as { messages: unknown[] }).messages;
	}
	if (arr === null) {
		return null;
	}
	return arr.map((message) => spendLogBlockId(message));
}

/**
 * 两条有序序列的最长公共前缀（分叉点）。
 * @param a
 * @param b
 */
export function longestCommonPrefix(a: readonly string[], b: readonly string[]): string[] {
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) {
		i += 1;
	}
	return a.slice(0, i);
}

/**
 * full 是否以 prefix 为前缀（prefix 是 full 的延续）。
 * @param full
 * @param prefix
 */
export function startsWith(full: readonly string[], prefix: readonly string[]): boolean {
	return prefix.length <= full.length && prefix.every((value, index) => full[index] === value);
}

/**
 * 决定一次请求该归并到哪条分支。
 *
 * 候选里优先选公共前缀最长的；长度相同时优先能直接推进的分支（head 是请求序列的前缀），
 * 避免在能线性延续时误判分叉；仍相同则沿用调用方给的顺序（最近的在前）。
 * @param existing - 该会话现有的分支（调用方按最近更新在前排序）
 * @param orderedBlockIds - 本次请求的有序块 ID
 * @returns 要执行的动作
 */
export function planSessionBranchMerge(
	existing: readonly SessionBranchCandidate[],
	orderedBlockIds: readonly string[],
): SessionBranchMergePlan {
	const headPrefix = [...orderedBlockIds];
	let best: { branchId: string; head: readonly string[]; lcp: string[]; extendable: boolean } | null = null;
	for (const candidate of existing) {
		const lcp = longestCommonPrefix(orderedBlockIds, candidate.headPrefix);
		if (lcp.length === 0) {
			continue;
		}
		const extendable = startsWith(orderedBlockIds, candidate.headPrefix);
		const better = best === null || lcp.length > best.lcp.length || (lcp.length === best.lcp.length && extendable && !best.extendable);
		if (better) {
			best = { branchId: candidate.branchId, head: candidate.headPrefix, lcp: lcp, extendable: extendable };
		}
	}
	if (best === null) {
		return { kind: "create_root", headPrefix: headPrefix };
	}
	if (best.extendable) {
		return { kind: "advance", branchId: best.branchId, headPrefix: headPrefix };
	}
	return { kind: "fork", parentBranchId: best.branchId, basePrefix: best.lcp, headPrefix: headPrefix };
}
