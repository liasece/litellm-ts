/**
 * 用 TypeScript 语法树区分静态、动态和类型依赖。源码中的注释、测试样例字符串
 * 不能形成边，别名、转导出与单引号也不能成为绕过架构检查的途径。
 */
import ts from "typescript";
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
	/** 端点组合只允许引入具名注册函数。 */
	readonly registrationOnly: boolean;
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
	return /\.[cm]?[jt]sx?$/.test(name) && !/\.(test|spec|d)\.[cm]?[jt]sx?$/.test(name);
}

/**
 * 递归列出目录下的文件，路径缺失或不可读时让检查失败。
 * @param directory - 起始目录
 * @param include - 文件名过滤
 */
function walk(directory: string, include: (name: string) => boolean): string[] {
	const entries = readdirSync(directory, { withFileTypes: true });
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

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".cjs", ".mjs"];

/**
 * 解析所有静态可知的模块依赖，保留类型边。
 * @param file - 文件名
 * @param source - 文件正文
 * @param record - 登记模块说明符与是否仅作类型使用
 */
export function visitImports(file: string, source: string, record: (specifier: string, typeOnly: boolean, node: ts.Node) => void): void {
	const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
			const clause = node.importClause;
			const bindings = clause?.namedBindings;
			record(
				node.moduleSpecifier.text,
				Boolean(
					clause?.isTypeOnly ||
					(!clause?.name &&
						bindings &&
						ts.isNamedImports(bindings) &&
						bindings.elements.length > 0 &&
						bindings.elements.every((e) => e.isTypeOnly)),
				),
				node,
			);
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
			const names = node.exportClause;
			record(
				node.moduleSpecifier.text,
				Boolean(
					node.isTypeOnly ||
					(names && ts.isNamedExports(names) && names.elements.length > 0 && names.elements.every((e) => e.isTypeOnly)),
				),
				node,
			);
		} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
			record(node.argument.literal.text, true, node);
		} else if (
			ts.isImportEqualsDeclaration(node) &&
			ts.isExternalModuleReference(node.moduleReference) &&
			ts.isStringLiteralLike(node.moduleReference.expression)
		) {
			record(node.moduleReference.expression.text, node.isTypeOnly, node);
		} else if (
			ts.isCallExpression(node) &&
			(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
				(ts.isIdentifier(node.expression) && node.expression.text === "require"))
		) {
			const first = node.arguments[0];
			if (first && ts.isStringLiteralLike(first)) {
				record(first.text, false, node);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(ast);
}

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
	const stem = base.replace(/\.[cm]?jsx?$/, "");
	for (const candidate of [base, ...SOURCE_EXTENSIONS.flatMap((ext) => [stem + ext, join(base, "index" + ext)])]) {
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
	const byTarget = new Map<string, SourceEdge>();
	const record = (specifier: string, typeOnly: boolean, node: ts.Node) => {
		const target = resolveSpecifier(file, specifier, fileSet);
		if (target === null) {
			return;
		}
		const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
		const bindings = clause?.namedBindings;
		const registrationOnly = Boolean(
			!clause?.name &&
			bindings &&
			ts.isNamedImports(bindings) &&
			bindings.elements.length > 0 &&
			bindings.elements.every((symbol) => /^register[A-Z]/.test((symbol.propertyName ?? symbol.name).text)),
		);
		const previous = byTarget.get(target);
		byTarget.set(target, {
			target: target,
			typeOnly: (previous?.typeOnly ?? true) && typeOnly,
			registrationOnly: (previous?.registrationOnly ?? true) && registrationOnly,
		});
	};
	visitImports(file, source, record);
	return [...byTarget.values()];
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
