import ts from "typescript";
import { collectSourceGraph } from "../core/architecture/SourceImportGraph";

/** 跟随 schema 声明同时检查 ORM 符号和 SQL 中的实际表名。 */
function tablesIn(source: string): Array<[string, string]> {
	const sourceFile = ts.createSourceFile("schema.ts", source, ts.ScriptTarget.Latest);
	const result: Array<[string, string]> = [];
	for (const statement of sourceFile.statements) {
		if (!ts.isVariableStatement(statement)) {
			continue;
		}
		for (const decl of statement.declarationList.declarations) {
			const init = decl.initializer;
			if (
				!ts.isIdentifier(decl.name) ||
				!init ||
				!ts.isCallExpression(init) ||
				!ts.isIdentifier(init.expression) ||
				init.expression.text !== "pgTable"
			) {
				continue;
			}
			const first = init.arguments[0];
			if (first && ts.isStringLiteralLike(first)) {
				result.push([decl.name.text, first.text]);
			}
		}
	}
	return result;
}

/** 查找表访问和绕开工厂构造仓储的入口。 */
function inspect(file: string, source: string, symbols: Set<string>, names: Set<string>): Set<string> {
	const violations = new Set<string>();
	const aliases = new Set<string>();
	const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
	function visit(node: ts.Node): void {
		if (ts.isIdentifier(node) && symbols.has(node.text)) {
			violations.add("table");
		}
		if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
			if (symbols.has(node.text)) {
				violations.add("table");
			}
			for (const match of node.text.matchAll(/\b(?:from|join|into|update|truncate(?:\s+table)?)\s+(?:"?\w+"?\.)?"?(\w+)/giu)) {
				if (names.has(match[1]!.toLowerCase())) {
					violations.add("table");
				}
			}
		}
		if (ts.isImportSpecifier(node) && node.propertyName && node.propertyName.text.endsWith("Repository")) {
			aliases.add(node.name.text);
		}
		if (ts.isNewExpression(node)) {
			const key = node.expression.getText(ast);
			if (key.endsWith("Repository") || aliases.has(key)) {
				violations.add("new");
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(ast);
	return violations;
}

describe("表访问与仓储实例边界", () => {
	it("只有仓储可以访问数据表，业务从工厂取用仓储", () => {
		const graph = collectSourceGraph({ root: process.cwd(), directory: "src" });
		const schema = "src/db/schema/";
		const tables = graph.files
			.filter((file) => graph.display(file).startsWith(schema))
			.flatMap((file) => tablesIn(graph.sourceOf(file)));
		expect(tables.length).toBeGreaterThan(0);
		const symbols = new Set(tables.map(([symbol]) => symbol));
		const names = new Set(tables.map(([, name]) => name.toLowerCase()));
		const violations: string[] = [];
		for (const file of graph.files) {
			const path = graph.display(file);
			if (path.startsWith(schema) || /^src\/repositories\/.*Repository\.ts$/.test(path)) {
				continue;
			}
			const problems = inspect(file, graph.sourceOf(file), symbols, names);
			// 自检读取 schema 结构，容器可装配仓储，两者均不能代替对方的职责。
			if (path === "src/core/db/SchemaPreflight.ts") {
				problems.delete("table");
			}
			if (path === "src/container.ts") {
				problems.delete("new");
			}
			if (problems.size) {
				violations.push(path + " " + [...problems].join(","));
			}
		}
		expect(violations).toEqual([]);
	});
	it.each([
		["import {accounts as a} from './schema'; db.select().from(a)", ["table"]],
		["db.select().from(schema['accounts'])", ["table"]],
		["sql('SELECT * FROM public.AccountTable')", ["table"]],
		["import {UserRepository as User} from './repo'; new User(db)", ["new"]],
		["// FROM AccountTable\nuserRepositoryFor(db)", []],
	])("检查 %s", (code, expected) => {
		expect([...inspect("x.ts", code as string, new Set(["accounts"]), new Set(["accounttable"]))]).toEqual(expected);
	});
});
