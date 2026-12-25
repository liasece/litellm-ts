import ts from "typescript";
import { collectSourceGraph, visitImports } from "./SourceImportGraph";

const eventSymbols = new Set([
	"EventEmitter",
	"dispatchEvent",
	"emit",
	"$emit",
	"publish",
	"subscribe",
	"onScrape",
	"listeners",
	"subscribers",
	"AppStorage",
]);
const eventPackages = new Set(["node:events", "events", "mitt", "tiny-emitter", "eventemitter3"]);

/** 阻止事件注册表与发布订阅入口。平台的 socket.on、进程信号和 AbortSignal 仍由平台管理。 */
function eventSources(file: string, source: string): string[] {
	const findings = new Set<string>();
	visitImports(file, source, (name, _typeOnly, node) => {
		if (!eventPackages.has(name)) {
			return;
		}
		if ((name === "events" || name === "node:events") && ts.isImportDeclaration(node) && !node.importClause?.name) {
			const symbols = node.importClause?.namedBindings;
			// once(response,"drain") 用于遵守 Node 流背压。
			if (
				symbols &&
				ts.isNamedImports(symbols) &&
				symbols.elements.every((symbol) => (symbol.propertyName ?? symbol.name).text === "once")
			) {
				return;
			}
		}
		findings.add(name);
	});
	const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
	const callbacks = new Set<string>();
	const callbackType = (type: ts.TypeNode): boolean =>
		ts.isFunctionTypeNode(type) || (ts.isTypeReferenceNode(type) && callbacks.has(type.typeName.getText(ast)));
	for (const statement of ast.statements) {
		if (ts.isTypeAliasDeclaration(statement) && callbackType(statement.type)) {
			callbacks.add(statement.name.text);
		}
	}
	function visit(node: ts.Node): void {
		if (ts.isIdentifier(node) && eventSymbols.has(node.text)) {
			findings.add(node.text);
		}
		if (
			ts.isElementAccessExpression(node) &&
			ts.isStringLiteralLike(node.argumentExpression) &&
			eventSymbols.has(node.argumentExpression.text)
		) {
			findings.add(node.argumentExpression.text);
		}
		if (ts.isNewExpression(node) && node.expression.getText(ast).split(".").at(-1) === "EventTarget") {
			findings.add("EventTarget");
		}
		if (ts.isNewExpression(node) && node.expression.getText(ast) === "Set" && node.typeArguments?.some(callbackType)) {
			findings.add("Set<callback>");
		}
		if (ts.isTypeReferenceNode(node) && node.typeName.getText(ast) === "Set" && node.typeArguments?.some(callbackType)) {
			findings.add("Set<callback>");
		}
		// 路由请求局部的清理栈按顺序释放资源，不持有跨请求订阅。
		if (
			ts.isPropertyDeclaration(node) &&
			node.type &&
			ts.isTypeReferenceNode(node.type) &&
			node.type.typeName.getText(ast) === "Array" &&
			node.type.typeArguments?.some(callbackType)
		) {
			findings.add("Array<callback>");
		}
		ts.forEachChild(node, visit);
	}
	visit(ast);
	return [...findings];
}

describe("进程内显式调用", () => {
	it("服务源码没有通用事件总线或订阅集合", () => {
		const graph = collectSourceGraph({ root: process.cwd(), directory: "src" });
		const findings = graph.files.flatMap((file) =>
			eventSources(file, graph.sourceOf(file)).map((key) => graph.display(file) + " " + key),
		);
		expect(findings).toEqual([]);
	});
	it.each([
		"bus.emit('updated')",
		"bus?.subscribe(fn)",
		"bus['publish'](v)",
		"new EventTarget()",
		"import {EventEmitter as Hub} from 'events'",
		"type Sink = () => void; const sinks = new Set<Sink>()",
		"class A { private hooks: Array<() => void> = []; }",
	])("阻止 %s", (source) => {
		expect(eventSources("example.ts", source)).not.toHaveLength(0);
	});
	it("允许系统输入、原生连接事件以及文档字符串", () => {
		expect(
			eventSources(
				"example.ts",
				"import {once} from 'node:events'; socket.on('close',stop); signal.addEventListener('abort',stop); const s='bus.emit()'; // subscribe()",
			),
		).toEqual([]);
	});
});
