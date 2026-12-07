/**
 * 源码导入图：给架构门禁共用的文件遍历、说明符解析与强连通分量。
 *
 * 三条门禁（环、事件关键词、同层互调）都要回答「谁 import 了谁」，如果各自写一份
 * 正则与目录遍历，三份实现迟早对「什么算一条边」给出不同答案：一个把类型导入当边、
 * 一个不算，于是环检测说干净而同层检查说违规。这里把口径固定在一处：
 *
 * - 边只由静态 `import ... from "x"` 与动态 `import("x")` 产生，相对说明符才解析。
 * - 类型导入（`import type`、`import("x").T`）单独标记，环检测据此区分运行时真环与编译期环。
 * - 解析按 Node 的 TS 习惯尝试 `x.ts`、`x.tsx`、`x/index.ts`，不猜其它后缀。
 *
 * 测试文件与构建产物不在图里：它们是使用方而不是结构的一部分，`app.ts` 反过来 import
 * 一个 `*.test.ts` 才是要报的错。
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** 图上的一条边。 */
export interface SourceEdge {
	/** 被导入文件的绝对路径。 */
	readonly target: string;
	/**
	 * 是否只出现在类型位置（`import type` 或 `import("x").T`）。
	 *
	 * 类型边不产生运行时耦合，但仍然是双向耦合，环检测要把两类分开报告。
	 */
	readonly typeOnly: boolean;
}

/** 一棵源码树。 */
export interface SourceGraph {
	/** 仓库根目录（绝对路径）。 */
	readonly root: string;
	/** 参与分析的源文件（绝对路径，已排序）。 */
	readonly files: readonly string[];
	/** 文件 → 它的出边（目标一定是 `files` 里的文件）。 */
	edgesOf(file: string): readonly SourceEdge[];
	/** 文件 → 源码文本，读一次缓存。 */
	sourceOf(file: string): string;
	/** 相对仓库根目录的展示路径。 */
	display(file: string): string;
}

/** 收集选项。 */
export interface CollectOptions {
	/** 仓库根目录，绝对路径。 */
	readonly root: string;
	/** 相对仓库根的起始目录，例如 `src`。 */
	readonly directory: string;
	/** 只收哪些文件名；默认是 `.ts` 且不是 `.test.ts`。 */
	readonly include?: (name: string) => boolean;
}

/**
 * 默认只收非测试的 TypeScript 源文件。
 * @param name - 文件名
 */
export function isProductionSource(name: string): boolean {
	return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts");
}

/**
 * 递归列出目录下的文件；目录不存在时返回空数组，由调用方决定是否算失败。
 * @param directory - 起始目录
 * @param include - 文件名过滤
 */
function walk(directory: string, include: (name: string) => boolean): string[] {
	let entries;
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const entry of entries) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...walk(path, include));
		} else if (include(entry.name)) {
			files.push(path);
		}
	}
	return files;
}

/** 静态导入：`import ... from "x"`、`import "x"`、`export ... from "x"`。 */
const STATIC_IMPORT = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?([\s\S]*?)from\s+"([^"]+)"|(?:^|\n)\s*import\s+"([^"]+)"/g;

/** 动态导入：`import("x")`；带泛型的 `import("x").T` 只是类型位置。 */
const DYNAMIC_IMPORT = /import\(\s*"([^"]+)"\s*\)(\s*\.)/g;

/**
 * 解析一个相对说明符到真实文件；不是相对路径或文件不存在时返回 null。
 * @param fromFile - 发起导入的文件
 * @param specifier - import 里的原始字符串
 * @param fileSet - 参与分析的全体文件
 */
function resolveSpecifier(fromFile: string, specifier: string, fileSet: ReadonlySet<string>): string | null {
	if (!specifier.startsWith(".")) {
		return null;
	}
	const base = resolve(dirname(fromFile), specifier);
	for (const candidate of [base + ".ts", base + ".tsx", join(base, "index.ts")]) {
		if (fileSet.has(candidate)) {
			return candidate;
		}
	}
	return null;
}

/**
 * 从一个文件里抽边，按目标去重：同一文件既 import 值又 import 类型时保留「有值导入」那条。
 * @param file - 源文件
 * @param source - 源码文本
 * @param fileSet - 参与分析的全体文件
 */
function edgesOfFile(file: string, source: string, fileSet: ReadonlySet<string>): SourceEdge[] {
	const byTarget = new Map<string, boolean>();
	const record = (specifier: string, typeOnly: boolean) => {
		const target = resolveSpecifier(file, specifier, fileSet);
		if (target === null) {
			return;
		}
		byTarget.set(target, (byTarget.get(target) ?? true) && typeOnly);
	};
	for (const match of source.matchAll(STATIC_IMPORT)) {
		if (match[3] !== undefined) {
			// `import type {...} from` 是纯类型；`import { type X, y }` 里若有值成员仍是值边。
			const typeOnly = match[1] !== undefined;
			record(match[3], typeOnly);
		} else if (match[4] !== undefined) {
			record(match[4], false);
		}
	}
	for (const match of source.matchAll(DYNAMIC_IMPORT)) {
		record(match[1] as string, true);
	}
	return [...byTarget.entries()].map(([target, typeOnly]) => ({ target: target, typeOnly: typeOnly }));
}

/**
 * 建立一棵源码树。
 * @param options - 根目录、起始目录与收录规则
 */
export function collectSourceGraph(options: CollectOptions): SourceGraph {
	const include = options.include ?? isProductionSource;
	const files = walk(join(options.root, options.directory), include).sort();
	const fileSet = new Set(files);
	const sources = new Map<string, string>();
	const edges = new Map<string, SourceEdge[]>();
	const sourceOf = (file: string): string => {
		let source = sources.get(file);
		if (source === undefined) {
			source = readFileSync(file, "utf8");
			sources.set(file, source);
		}
		return source;
	};
	return {
		root: options.root,
		files: files,
		sourceOf: sourceOf,
		display: (file) => relative(options.root, file).split(sep).join("/"),
		edgesOf: (file) => {
			let value = edges.get(file);
			if (value === undefined) {
				value = edgesOfFile(file, sourceOf(file), fileSet);
				edges.set(file, value);
			}
			return value;
		},
	};
}

/**
 * 求强连通分量（Tarjan），只返回真正的环：多于一个节点，或自导入。
 * @param graph - 源码树
 * @param options - `includeTypeEdges` 为 false 时只看值导入（运行时真环）
 */
export function findImportCycles(graph: SourceGraph, options: { readonly includeTypeEdges: boolean }): string[][] {
	const adjacency = new Map<string, string[]>();
	for (const file of graph.files) {
		adjacency.set(
			file,
			graph
				.edgesOf(file)
				.filter((edge) => options.includeTypeEdges || !edge.typeOnly)
				.map((edge) => edge.target),
		);
	}
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const components: string[][] = [];
	let counter = 0;
	const strongConnect = (node: string): void => {
		index.set(node, counter);
		low.set(node, counter);
		counter += 1;
		stack.push(node);
		onStack.add(node);
		for (const next of adjacency.get(node) ?? []) {
			if (!index.has(next)) {
				strongConnect(next);
				low.set(node, Math.min(low.get(node) as number, low.get(next) as number));
			} else if (onStack.has(next)) {
				low.set(node, Math.min(low.get(node) as number, index.get(next) as number));
			}
		}
		if (low.get(node) === index.get(node)) {
			const component: string[] = [];
			let member: string;
			do {
				member = stack.pop() as string;
				onStack.delete(member);
				component.push(member);
			} while (member !== node);
			const selfLoop = component.length === 1 && (adjacency.get(node) ?? []).includes(node);
			if (component.length > 1 || selfLoop) {
				components.push(component.sort());
			}
		}
	};
	for (const file of graph.files) {
		if (!index.has(file)) {
			strongConnect(file);
		}
	}
	return components;
}
