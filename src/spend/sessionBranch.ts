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
import { createHash } from "node:crypto";
import { canonicalJson } from "./SpendLogBlocks";

/**
 * 分支血缘用的消息身份：先做语义归一化，再取内容哈希。
 *
 * 不能直接用存储层的块 ID。生产数据显示同一条消息在相邻请求里有两种等价写法：
 * `content` 可能是字符串或单元素 text 块数组，且块上可能带 `cache_control`（请求级
 * 缓存标注，不属于消息内容）。按字节比对会把它们当成不同消息，于是线性追加的对话
 * 每一轮都被判定为分叉。归一化后再哈希，前缀比较才能反映真实的消息序列。
 *
 * 存储层块 ID 保持不变：它服务去重与寻址，改动会波及已落库的行。
 * @param message - 单条消息
 * @returns 稳定的血缘块 ID
 */
export function lineageBlockId(message: unknown): string {
	const normalized = normalizeMessage(message);
	return createHash("sha256").update(canonicalJson(normalized), "utf8").digest().subarray(0, 16).toString("base64url");
}

/**
 * 递归去掉请求级标注，并把字符串 content 统一成单元素 text 块数组。
 * @param value
 */
function normalizeMessage(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => normalizeMessage(item));
	}
	if (value === null || typeof value !== "object") {
		return value;
	}
	const source = value as Record<string, unknown>;
	const normalized: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(source)) {
		// cache_control 标注的是「这条消息在本次请求里要不要写缓存」，不是内容本身。
		if (key === "cache_control") {
			continue;
		}
		normalized[key] = normalizeMessage(item);
	}
	if (typeof normalized.content === "string") {
		normalized.content = [{ type: "text", text: normalized.content }];
	}
	return normalized;
}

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
	return arr.map((message) => lineageBlockId(message));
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
