import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "@vue/compiler-sfc";
import ts from "typescript";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";

// 只判断声明实际命中的节点。公共容器内的业务子项仍能管理自己的留白。
function targetsUi(selector, aliases) {
	for (const node of [...selector.nodes].reverse()) {
		if (node.type === "combinator") break;
		if (node.type === "class" && (node.value.startsWith("ui-") || aliases.has(node.value))) return true;
		if (
			node.type === "pseudo" &&
			[":deep", ":is", ":where", ":global"].includes(node.value) &&
			node.nodes?.some((child) => targetsUi(child, aliases))
		)
			return true;
	}
	return false;
}
function inspectInsets(source, report, aliases) {
	const root = postcss.parse(source, { from: undefined });
	root.walkRules((rule) => {
		if (!rule.nodes.some((n) => n.type === "decl" && /^padding(?:-|$)/i.test(n.prop))) return;
		const selectors = selectorParser().astSync(rule.selector);
		if (selectors.nodes.some((selector) => targetsUi(selector, aliases))) report("业务样式越界设置公共组件内边距 " + rule.selector);
	});
}

const filePattern = /\.(?:[cm]?[jt]sx?|vue|css|scss|html)$/;
const privateEndpoint =
	/\/(?:api|transport)\/|\/gateway\/data\/|\/(?:QueryScope|AccessResource|IdentityRepository|IdentityService|PlaygroundTransportData|LogChannel)(?:\.|$)/;
const channel =
	/^(?:fetch|sendBeacon|WebSocket|EventSource|XMLHttpRequest|WebTransport|RequestInit|HttpApiClient|dashboardFetch|requestJson|inferenceRequest|createPlaygroundFetch)$/;
const feature = (file) => file.match(/^src\/features\/([^/]+)\//)?.[1];
function resolve(file, specifier) {
	const target = specifier.split("?")[0];
	if (target.startsWith("@/")) return path.normalize("src/" + target.slice(2));
	if (target.startsWith("/")) return path.normalize(target.slice(1));
	return target.startsWith(".") ? path.join(path.dirname(file), target) : target;
}
function collect(dir, files) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) collect(file, files);
		else if (filePattern.test(file) && !/\.(?:test|spec)\.[jt]sx?$/.test(file)) files.set(file, readFileSync(file, "utf8"));
	}
}
export function audit(files) {
	const issues = new Set(),
		edges = new Map();
	// 模板与样式可能分文件且读取顺序不固定。按功能收集静态类名，避免把其他功能的同名类误判为控件。
	const names = new Map(),
		styles = [];
	for (const [file, source] of files) {
		const scope = feature(file);
		if (!names.has(scope)) names.set(scope, new Set());
		const aliases = names.get(scope);
		const deps = new Set();
		edges.set(file, deps);
		const report = (message) => issues.add(file + " — " + message);
		const data = /^src\/features\/(?:[^/]+\/)+data\//.test(file);
		const platform = feature(file) === "platform" || file.startsWith("src/base/");
		const raw = file.startsWith("src/features/platform/transport/");
		const lower = /\/(?:data|logic|support|render|api|transport|stores)\//.test(file);
		const privateBindings = new Set();
		const link = function (specifier) {
			const target = resolve(file, specifier);
			if (/^(?:mitt|tiny-emitter|eventemitter3|(?:node:)?events)$/.test(specifier)) report("事件总线 " + target);
			if (
				!data &&
				!raw &&
				(privateEndpoint.test("/" + target) ||
					/^(axios|ky|superagent|undici|socket\.io-client|node:https?|ofetch)(\/|$)/.test(target))
			)
				report("私有请求入口 " + target);
			if (platform && feature(target) && feature(target) !== "platform") report("平台反向引用 " + target);
			if (lower && /\/ui\//.test(target)) report("反向引用组件 " + target);
			if (/\/(?:data|support|logic|api|render)\//.test(file) && /\/stores\//.test(target)) report("反向引用 Store " + target);
			if (/\/stores\//.test(file) && /\/stores\//.test(target) && feature(file) !== feature(target))
				report("跨域 Store 应在装配层组合 " + target);
			if (/\.(?:test|spec)(?:\.|$)/.test(target)) report("运行端依赖测试模块");
			if (target.includes("*")) {
				const matcher = new RegExp(
					"^" + target.replaceAll(".", "\\.").replaceAll("**", "§").replaceAll("*", "[^/]*").replaceAll("§", ".*") + "$",
				);
				for (const candidate of files.keys()) if (matcher.test(candidate)) link(candidate);
				return;
			}
			const base = target.replace(/\.m?js$/, "");
			for (const option of [target, base + ".ts", base + ".tsx", base + ".js", base + "/index.ts", base + "/index.js"]) {
				if (files.has(option)) {
					deps.add(option);
					break;
				}
			}
		};
		const inspect = function (text) {
			const tree = ts.createSourceFile(
				file,
				text,
				ts.ScriptTarget.Latest,
				true,
				file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
			);
			function visit(n) {
				if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
					const spec = n.moduleSpecifier?.text;
					if (spec) {
						if (
							!(
								spec === "node:http" &&
								ts.isImportDeclaration(n) &&
								n.importClause?.getText(tree).replaceAll(" ", "") === "{createServer}"
							)
						)
							link(spec);
						if (privateEndpoint.test("/" + resolve(file, spec))) {
							if (ts.isExportDeclaration(n)) report("转发私有请求入口");
							else {
								const clause = n.importClause;
								if (clause?.name) privateBindings.add(clause.name.text);
								const bindings = clause?.namedBindings;
								if (bindings && ts.isNamedImports(bindings))
									for (const b of bindings.elements) privateBindings.add(b.name.text);
								else if (bindings) privateBindings.add(bindings.name.text);
							}
						}
					}
				}
				if (
					!data &&
					!raw &&
					!(
						n.parent &&
						ts.isBinaryExpression(n.parent) &&
						n.parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
					) &&
					(ts.isStringLiteralLike(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isTemplateHead(n)) &&
					/^\/(?:user\/list|team\/list|organization\/list|v2\/team\/list|get_image|spend\/logs|subscriptions\/accounts)(?:$|[/?])/.test(
						n.text,
					)
				)
					report("资源地址必须由 data 构造");
				if (
					!data &&
					!raw &&
					ts.isIdentifier(n) &&
					!(platform && ts.isFunctionDeclaration(n.parent) && n.parent.name === n) &&
					/^(?:configureApiEnvironment|switchToWorkerUrl|getCsrfToken)$/.test(n.text)
				)
					report("不允许在业务层切换传输范围");
				if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) link(n.argument.literal.text);
				if (ts.isNewExpression(n) && n.expression.getText(tree) === "Set" && n.typeArguments?.some((t) => ts.isFunctionTypeNode(t)))
					report("回调注册表");
				if (ts.isCallExpression(n)) {
					const name = n.expression.getText(tree);
					if (/\.(?:subscribe|publish|emit|\$emit)$/.test(name)) report("进程内业务总线");
					if (
						!data &&
						!raw &&
						/\.(?:read|write|request|send|get|post|patch|put|delete)$/.test(name) &&
						n.arguments[0] &&
						ts.isStringLiteralLike(n.arguments[0]) &&
						/^\/(?:user|team|organization|key|model|spend|config|subscriptions)\//.test(n.arguments[0].text)
					)
						report("业务端点应在 data");
					if (n.expression.kind === ts.SyntaxKind.ImportKeyword || name === "require" || name === "import.meta.glob") {
						const arg = n.arguments[0];
						if (arg && ts.isStringLiteralLike(arg)) link(arg.text);
						else report("无法审计的动态依赖");
					}
					if (
						!data &&
						/\.(?:read|write|run|request|execute)$/.test(name) &&
						n.arguments.some((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a))
					)
						report("不得把请求闭包传给资源");
					if (
						!data &&
						/\.(?:get|post|put|delete|patch|request|send)$/.test(name) &&
						/^(?:this\.)?(?:api|http|client|transport|gateway|request)(?:\.|$)/i.test(name) &&
						n.arguments[0] &&
						ts.isStringLiteralLike(n.arguments[0]) &&
						n.arguments[0].text.startsWith("/")
					)
						report("注入原始请求");
				}
				if (
					ts.isIdentifier(n) ||
					(ts.isStringLiteralLike(n) && (ts.isElementAccessExpression(n.parent) || ts.isBindingElement(n.parent)))
				) {
					// The downloadable login utility must run from stdin. Its sole data operation
					// exchanges a temporary code. No other callback or arbitrary URL is a data boundary.
					const exchange =
						file === "public/deveco-login-helper.mjs" &&
						n.text === "fetch" &&
						ts.isCallExpression(n.parent) &&
						ts.isTemplateExpression(n.parent.arguments[0]) &&
						n.parent.arguments[0].head.text === "https://" &&
						n.parent.arguments[0].templateSpans[0].expression.getText(tree) === "LOGIN_HOST" &&
						ts.findAncestor(n, ts.isFunctionLike)?.name?.getText(tree) === "exchangeTempToken";
					if (!data && !raw && !exchange && channel.test(n.text)) report("绕过资源数据层 " + n.text);
					if (
						/^(?:CustomEvent|EventEmitter|dispatchEvent|BroadcastChannel)$/.test(n.text) ||
						(n.text === "EventTarget" && ts.isNewExpression(n.parent))
					)
						report("进程内事件 " + n.text);
					if (!platform && /^(?:innerWidth|innerHeight|visualViewport|matchMedia)$/.test(n.text))
						report("应由平台读取视口 " + n.text);
					if (
						privateBindings.has(n.text) &&
						(ts.isExportSpecifier(n.parent) ||
							ts.isExportAssignment(n.parent) ||
							ts.isShorthandPropertyAssignment(n.parent) ||
							(ts.isPropertyAssignment(n.parent) && n === n.parent.initializer) ||
							ts.isReturnStatement(n.parent) ||
							(ts.isVariableDeclaration(n.parent) && n === n.parent.initializer))
					)
						report("泄漏私有请求 " + n.text);
				}
				if (
					data &&
					!privateEndpoint.test("/" + file) &&
					(ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n)) &&
					/^(path|url|endpoint|uri)$/.test(n.parameters[0]?.name.getText(tree) ?? "") &&
					(ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) || !ts.isFunctionDeclaration(n)) &&
					/\b(?:requestJson|dashboardFetch|fetch)\s*[(<]/.test(n.getText(tree))
				)
					report("数据层不得暴露任意请求地址");
				if (
					!data &&
					!raw &&
					(ts.isFunctionTypeNode(n) || ts.isMethodSignature(n) || ts.isFunctionDeclaration(n) || ts.isArrowFunction(n)) &&
					/^(path|url|endpoint|uri)$/.test(n.parameters[0]?.name.getText(tree) ?? "") &&
					/(?:request|fetch|api|client|transport|gateway)/i.test(n.name?.getText(tree) ?? n.parent?.name?.getText(tree) ?? "")
				)
					report("注入原始请求函数");
				ts.forEachChild(n, visit);
			}
			visit(tree);
		};
		const css = function (text) {
			if (!platform) styles.push({ text, report, aliases });
			if (!platform && /env\(\s*safe-area-inset-/.test(text)) report("安全区由平台统一分配");
			for (const m of text.matchAll(/@import\s+["']([^"']+)/g)) link(m[1]);
		};
		if (file.endsWith(".vue")) {
			const { descriptor: v, errors } = parse(source, { filename: file });
			if (errors.length) report("无法解析 Vue");
			for (const script of [v.script, v.scriptSetup])
				if (script) {
					if (script.src) link(script.src);
					inspect(script.content);
				}
			for (const style of v.styles) {
				if (style.src) link(style.src);
				css(style.content);
			}
			if (v.template?.src) link(v.template.src);
			const scan = (n) => {
				if (!n) return;
				if (n.type === 1)
					for (const attr of n.props) {
						if (attr.type === 7 && attr.exp) inspect(attr.exp.content);
						if (!platform && /^(?:Ui[A-Z]|ui-)/.test(n.tag)) {
							if (attr.type === 6 && attr.name === "class")
								for (const name of attr.value?.content.split(/\s+/) ?? []) if (name) aliases.add(name);
							const style =
								attr.type === 6 && attr.name === "style"
									? attr.value?.content
									: attr.type === 7 && attr.name === "bind" && attr.arg?.content === "style"
										? attr.exp?.content
										: undefined;
							if (style && /\bpadding(?:-[a-z-]+|[A-Z][a-zA-Z]*)?['"]?\s*:/.test(style))
								report("内联样式越界设置公共组件内边距 " + n.tag);
						}
					}
				if (n.type === 5) inspect(n.content.content);
				for (const child of n.children ?? []) scan(child);
			};
			scan(v.template?.ast);
		} else if (file.endsWith(".html")) {
			for (const m of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
				const src = m[1].match(/src=["']([^"']+)/)?.[1];
				if (src) link(src);
				else inspect(m[2]);
			}
		} else if (file.endsWith("css")) css(source);
		else inspect(source);
	}
	for (const { text, report, aliases } of styles) inspectInsets(text, report, aliases);
	const done = new Set(),
		stack = new Set();
	function check(file) {
		if (stack.has(file)) {
			issues.add("循环依赖 " + [...stack, file].slice([...stack].indexOf(file)).join(" → "));
			return;
		}
		if (done.has(file)) return;
		stack.add(file);
		for (const target of edges.get(file)) check(target);
		stack.delete(file);
		done.add(file);
	}
	for (const file of files.keys()) check(file);
	return [...issues];
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	const files = new Map([["index.html", readFileSync("index.html", "utf8")]]);
	for (const dir of ["src", "public", "../../src/shared"]) collect(dir, files);
	const issues = audit(files);
	console.log(
		files.size +
			" sources, " +
			new Set([...files.keys()].map(feature).filter(Boolean)).size +
			" features, " +
			issues.length +
			" violations",
	);
	for (const issue of issues) console.error(issue);
	if (issues.length) process.exitCode = 1;
}
