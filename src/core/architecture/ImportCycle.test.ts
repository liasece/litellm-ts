import { collectSourceGraph, findImportCycles, visitImports } from "./SourceImportGraph";

/**
 * 门禁：后端源码不能有循环依赖（公司架构标准第二条）。
 *
 * `make check-circular` 用 madge 查的是运行时环，且只看 `src/`；这条用例把它变成
 * 可断言的门禁，并把两类环分开：
 *
 * - 值环：所有边都是值导入，运行时真的互相依赖，模块加载顺序会决定一半初始化结果。
 * - 含类型边的环：部分或所有边只在类型位置（`import type`、`import("x").T`），运行时不加载，
 *   但仍然是双向耦合：两边改同一份类型时没有单方向的事实源。
 *
 * 规则是「零容忍、无白名单」：出现环就修依赖，不登记基线。过去的做法是只跑一次
 * madge、没有门禁，几个月后环会重新长回来。
 */

/** 与 jest 的根目录一致：从仓库根运行。 */
const ROOT = process.cwd();

/** 把环格式化成 `a.ts -> b.ts -> a.ts`，失败信息直接可读。 */
function describeCycle(graph: ReturnType<typeof collectSourceGraph>, component: readonly string[]): string {
	const members = new Set(component);
	const start = component[0] as string;
	const path: string[] = [start];
	let current = start;
	for (let step = 0; step < component.length * 4; step++) {
		const next = graph
			.edgesOf(current)
			.map((edge) => edge.target)
			.find((target) => members.has(target) && !path.includes(target) && target !== start);
		if (next === undefined) {
			break;
		}
		path.push(next);
		current = next;
	}
	path.push(start);
	return path.map((file) => graph.display(file)).join(" -> ");
}

describe("架构边界：循环依赖", () => {
	const graph = collectSourceGraph({ root: ROOT, directory: "src" });

	it("有源文件可分析", () => {
		// 目录改了名或遍历写错时，空图会让下面的断言毫无意义地通过。
		expect(graph.files.length).toBeGreaterThan(100);
	});

	it("没有值导入构成的运行时环", () => {
		const cycles = findImportCycles(graph, { includeTypeEdges: false });
		expect(cycles.map((component) => describeCycle(graph, component))).toEqual([]);
	});

	it("没有含类型导入的编译期环", () => {
		const cycles = findImportCycles(graph, { includeTypeEdges: true });
		expect(cycles.map((component) => describeCycle(graph, component))).toEqual([]);
	});
});

it("识别别名、转导出、动态导入和类型边，忽略示例字符串与注释", () => {
	const edges: Array<[string, boolean]> = [];
	visitImports(
		"a.ts",
		`
    // require("./bad")
    const sample = 'import("./bad")';
    import {type Foo as Alias} from './a';
    export {type Thing, value} from "./b";
    import other = require('./c');
    type Only = import("./d").Shape;
    void import("./e.js"); require("./f");
 `,
		(specifier, only) => {
			edges.push([specifier, only]);
		},
	);
	expect(edges).toEqual([
		["./a", true],
		["./b", false],
		["./c", false],
		["./d", true],
		["./e.js", false],
		["./f", false],
	]);
});
