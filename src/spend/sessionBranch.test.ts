import { lineageBlockId, longestCommonPrefix, planSessionBranchMerge, startsWith, toOrderedBlockIds } from "./sessionBranch";

/** 造一条消息；内容不同则块 ID 不同。 */
function message(text: string): Record<string, unknown> {
	return { role: "user", content: text };
}

describe("toOrderedBlockIds", () => {
	it("保留顺序且不去重：同一组块换个顺序得到不同的序列", () => {
		const a = message("a");
		const b = message("b");
		const forward = toOrderedBlockIds([a, b]);
		const backward = toOrderedBlockIds([b, a]);
		expect(forward).toHaveLength(2);
		expect(backward).toHaveLength(2);
		expect(forward).not.toEqual(backward);
	});

	it("接受 {messages: [...]} 包装", () => {
		const wrapped = toOrderedBlockIds({ messages: [message("a")] });
		expect(wrapped).toEqual(toOrderedBlockIds([message("a")]));
	});

	it("非消息体返回 null，表示不能据此分支", () => {
		expect(toOrderedBlockIds(undefined)).toBeNull();
		expect(toOrderedBlockIds(null)).toBeNull();
		expect(toOrderedBlockIds("text")).toBeNull();
		expect(toOrderedBlockIds({})).toBeNull();
	});
});

describe("最长公共前缀", () => {
	it("逐位比较，遇第一个不同即停", () => {
		expect(longestCommonPrefix(["a", "b", "c"], ["a", "b", "d"])).toEqual(["a", "b"]);
	});

	it("前缀关系按较短的一条截断", () => {
		expect(longestCommonPrefix(["a", "b"], ["a", "b", "c"])).toEqual(["a", "b"]);
		expect(longestCommonPrefix(["a", "b", "c"], ["a", "b"])).toEqual(["a", "b"]);
	});

	it("完全不同时为空", () => {
		expect(longestCommonPrefix(["a"], ["b"])).toEqual([]);
	});

	it("顺序不同的同组块不算共享前缀", () => {
		expect(longestCommonPrefix(["a", "b"], ["b", "a"])).toEqual([]);
	});

	it("startsWith 只认从第 0 位起的延续", () => {
		expect(startsWith(["a", "b", "c"], ["a", "b"])).toBe(true);
		expect(startsWith(["a", "b"], ["a", "b", "c"])).toBe(false);
		expect(startsWith(["b", "a"], ["a"])).toBe(false);
	});
});

describe("planSessionBranchMerge", () => {
	const root = { branchId: "b_root", headPrefix: ["a", "b"] };

	it("请求是既有 head 的延续时推进该分支", () => {
		expect(planSessionBranchMerge([root], ["a", "b", "c"])).toEqual({
			kind: "advance",
			branchId: "b_root",
			headPrefix: ["a", "b", "c"],
		});
	});

	it("请求与 head 相同（重发同一上下文）也算延续，不额外建分支", () => {
		expect(planSessionBranchMerge([root], ["a", "b"])).toEqual({
			kind: "advance",
			branchId: "b_root",
			headPrefix: ["a", "b"],
		});
	});

	it("改写历史时以最长公共前缀为分叉点新建子分支", () => {
		expect(planSessionBranchMerge([root], ["a", "x"])).toEqual({
			kind: "fork",
			parentBranchId: "b_root",
			basePrefix: ["a"],
			headPrefix: ["a", "x"],
		});
	});

	it("与所有分支零共享时新建根分支", () => {
		expect(planSessionBranchMerge([root], ["z"])).toEqual({ kind: "create_root", headPrefix: ["z"] });
		expect(planSessionBranchMerge([], ["a"])).toEqual({ kind: "create_root", headPrefix: ["a"] });
	});

	it("选公共前缀最长的分支作为父分支", () => {
		const shallow = { branchId: "b_shallow", headPrefix: ["a", "b"] };
		const deep = { branchId: "b_deep", headPrefix: ["a", "b", "c", "d"] };
		expect(planSessionBranchMerge([shallow, deep], ["a", "b", "c", "e"])).toEqual({
			kind: "fork",
			parentBranchId: "b_deep",
			basePrefix: ["a", "b", "c"],
			headPrefix: ["a", "b", "c", "e"],
		});
	});

	it("公共前缀等长时优先能直接延续的分支，避免把线性推进误判成分叉", () => {
		const extended = { branchId: "b_extended", headPrefix: ["a", "b", "c"] };
		const sibling = { branchId: "b_sibling", headPrefix: ["a", "b", "x"] };
		expect(planSessionBranchMerge([sibling, extended], ["a", "b", "c", "d"])).toEqual({
			kind: "advance",
			branchId: "b_extended",
			headPrefix: ["a", "b", "c", "d"],
		});
	});

	it("分叉点只到第一个不同块，之后的共同尾部不进入 base", () => {
		const branch = { branchId: "b_root", headPrefix: ["a", "b", "z", "c"] };
		const plan = planSessionBranchMerge([branch], ["a", "b", "y", "c"]);
		expect(plan).toEqual({
			kind: "fork",
			parentBranchId: "b_root",
			basePrefix: ["a", "b"],
			headPrefix: ["a", "b", "y", "c"],
		});
	});
});

describe("lineageBlockId", () => {
	it("content 是字符串还是单元素 text 块数组，是同一个身份", () => {
		const asString = { role: "user", content: "hello" };
		const asBlocks = { role: "user", content: [{ type: "text", text: "hello" }] };
		expect(lineageBlockId(asString)).toBe(lineageBlockId(asBlocks));
	});

	it("请求级 cache_control 标注不影响身份", () => {
		const plain = { role: "user", content: [{ type: "text", text: "hello" }] };
		const cached = { role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] };
		expect(lineageBlockId(plain)).toBe(lineageBlockId(cached));
	});

	it("真正的内文差异仍然区分身份", () => {
		expect(lineageBlockId({ role: "user", content: "a" })).not.toBe(lineageBlockId({ role: "user", content: "b" }));
	});

	it("同样的等价写法下，线性追加的消息序列能识别为前缀", () => {
		const first = [{ role: "user", content: "hello" }];
		const second = [{ role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] }, message("x")];
		const previous = toOrderedBlockIds(first);
		const current = toOrderedBlockIds(second);
		expect(previous).not.toBeNull();
		expect(current).not.toBeNull();
		expect(longestCommonPrefix(current ?? [], previous ?? [])).toEqual(previous);
	});
});
