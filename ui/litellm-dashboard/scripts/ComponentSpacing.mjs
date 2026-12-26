// 从模板定义和实际使用处建立索引。先收集，再检查，文件遍历顺序不影响归属。

import path from "node:path";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import selectorParser from "postcss-selector-parser";
import postcss from "postcss";
import { parse, babelParse } from "@vue/compiler-sfc";

const key = (name) =>
	name
		.replace(/-/g, "")
		.replace(/Component$/i, "")
		.toLowerCase();
const scope = (file) =>
	file.match(/^.*?\/features\/[^/]+/)?.[0] ??
	file.split(/\/(?:ui|UI|Style|styles|style|components|pages)\//)[0].replace(/\/[^/]+\.\w+$/, "");
const add = (map, name, value) => {
	if (!map.has(name)) map.set(name, new Set());
	map.get(name).add(value);
};
const space = /(?:^|[;'"\s{,])padding(?:-[\w-]+|[A-Z]\w*)?["']?\s*:/;
const nonzero = (value) => !/^(?:(?:0(?:[a-z%]+)?|auto)\s*)+$/i.test(value.trim());
const gap = /(?:^|[;'"\s{,])margin(?:-[\w-]+|[A-Z]\w*)?["']?\s*:\s*([^;,}]+)/;
// 只看最终承接声明的节点，忽略祖先、条件以及伪元素。
function targets(sel, result = new Set()) {
	for (const part of [...sel.nodes].reverse()) {
		if (part.type === "combinator") break;
		if (part.type === "class") result.add(part.value);
		if (part.type === "id") result.add("#" + part.value);
		if (part.type === "pseudo") {
			if (/^::|^:(before|after)$/.test(part.value)) break;
			if ([":deep", ":global", ":is", ":where"].includes(part.value)) for (const child of part.nodes ?? []) targets(child, result);
		}
	}
	return result;
}
// 按变量定义取完整的表达式，支持跨行的对象、数组、computed 及局部别名。
function bindings(script) {
	let values;
	return (expression) => {
		if (!/^\s*[\w$]+\s*$/.test(expression)) return expression;
		if (!values) {
			values = new Map();
			const tree = babelParse(script, {
				sourceType: "module",
				plugins: ["typescript", "jsx", "decorators-legacy"],
				errorRecovery: true,
			});
			for (const node of tree.program.body) {
				if (node.type !== "VariableDeclaration") continue;
				for (const { id, init } of node.declarations)
					if (id.type === "Identifier" && init) values.set(id.name, script.slice(init.start, init.end));
			}
		}
		let current = expression.trim();
		const seen = new Set();
		while (values.has(current) && !seen.has(current)) {
			seen.add(current);
			current = values.get(current).trim();
		}
		return current;
	};
}
function classes(value, dynamic) {
	if (!dynamic) return value.trim().split(/\s+/).filter(Boolean);
	const found = new Set();
	for (const match of value.matchAll(/(['"\x60])((?:\\.|(?!\1).)*?)\1|(?:^|[{,])\s*([\w-]+)\s*(?=:|,|})/g)) {
		for (const c of (match[2] ?? match[3]).replace(/\$\{[^}]*\}/g, "*").split(/\s+/)) if (c) found.add(c);
	}
	return found;
}
export function audit(files) {
	const errors = new Set(),
		parts = [],
		templates = [],
		names = new Set(),
		owners = new Map(),
		rootsByClass = new Map(),
		passed = new Map(),
		links = new Map();
	const issue = (file, line, reason) => errors.add(file + ":" + line + " " + reason);
	for (const [file, source] of files) {
		if (!file.endsWith(".vue")) {
			if (/\.(?:css|scss|wxss)$/.test(file)) parts.push({ file, source, line: 0 });
			continue;
		}
		const { descriptor: d, errors: invalid } = parse(source, { filename: file });
		if (invalid.length) issue(file, 1, String(invalid[0]));
		names.add(key(path.basename(file, ".vue")));
		const script = [d.script?.content, d.scriptSetup?.content].join("\n");
		for (const block of d.styles)
			if (!block.src) parts.push({ file, source: block.content, line: block.loc.start.line - 1, scoped: block.scoped });
		for (const match of source.matchAll(/(?:\bimport\s*|<style[^>]*\bsrc=)["']([^"']+\.(?:css|scss|wxss))["']/g))
			add(
				links,
				match[1].startsWith("@/") ? file.split("src/")[0] + "src/" + match[1].slice(2) : path.join(path.dirname(file), match[1]),
				file,
			);
		const imports = new Set(Array.from(script.matchAll(/import\s+(\w+)\s+from\s+['"][^'"]+\.vue['"]/g), (m) => m[1]));
		templates.push({
			file,
			html: /\bv-html=/.test(d.template?.content ?? ""),
			root: d.template?.ast,
			imports,
			resolve: bindings(script),
		});
	}
	const dynamic = [],
		rootNodes = [];
	const track = (entry, c) => {
		const { file, component, top, group } = entry;
		if (component) add(passed, c, file);
		else {
			add(owners, c, file);
			if (top) {
				add(rootsByClass, c, file);
				group.add(c);
			}
		}
	};
	for (const { file, root, imports, resolve } of templates) {
		const visit = (node, top) => {
			if (!node) return;
			if (node.type === 1) {
				const tag = node.tag;
				const is = node.props.find((a) => a.arg?.content === "is")?.exp?.content ?? "";
				const nativeChoice = /^(as|tag)$/.test(is) || (/['"][a-z]+['"]/.test(is) && !/[A-Z]\w*(?:Component|Panel)\b/.test(is));
				const component =
					tag === "component" ? !nativeChoice : imports.has(tag) || names.has(key(tag)) || /^Ui[A-Z]|^ui-/.test(tag);
				const group = new Set();
				if (top && !component) rootNodes.push({ file, group, tag });
				for (const attr of node.props) {
					const bound = attr.type === 7 && attr.name === "bind";
					const name = bound ? attr.arg?.content : attr.type === 6 ? attr.name : null;
					const raw = bound ? attr.exp?.content : attr.value?.content;
					if (!raw) continue;
					const value = bound ? resolve(raw) : raw;
					if (name === "id" && !bound) track({ file, component, top, group }, "#" + value);
					if (name === "class") {
						for (const c of classes(value, bound)) {
							if (c.includes("*")) dynamic.push({ c, file, component, top, group });
							else track({ file, component, top, group }, c);
						}
					}
					if (name === "style" || (bound && !attr.arg)) {
						if (component && space.test(value)) issue(file, attr.loc.start.line, "控件内联留白 " + tag);
						if (top && !component && gap.test(value) && nonzero(value.match(gap)[1]))
							issue(file, attr.loc.start.line, "根节点内联外边距 " + tag);
					}
				}
				if (!["template", "transition", "Transition", "Teleport", "KeepAlive", "Suspense"].includes(tag)) top = false;
			}
			for (const child of node.children ?? []) visit(child, top);
		};
		visit(root, true);
	}

	const styles = [],
		definitions = new Map();
	for (const { file, source, line, scoped } of parts) {
		let ast;
		try {
			ast = postcss.parse(source.replace(/(^|[;{}])[ \t]*\/\/[^\n]*/gm, "$1"), { from: file });
		} catch (e) {
			issue(file, e.line, e.reason);
			continue;
		}
		ast.walkRules((rule) => {
			const decls = rule.nodes.filter((n) => n.type === "decl");
			const padding = decls.some((n) => /^padding(?:-|$)/i.test(n.prop));
			const margin = decls.some((n) => /^margin(?:-|$)/i.test(n.prop) && nonzero(n.value));
			if (!padding && !margin && !rule.selector.startsWith(".")) return;
			for (const sel of selectorParser().astSync(rule.selector).nodes) {
				const text = sel.toString().trim(),
					classes = targets(sel);
				if (rule.parent?.type === "rule" && text.startsWith("&") && !/^&\s/.test(text)) {
					for (const ancestor of selectorParser().astSync(rule.parent.selector).nodes) targets(ancestor, classes);
				}
				if (
					margin &&
					scoped &&
					/^[a-z][\w-]*$/.test(text) &&
					rootNodes.some((n) => n.file === file && n.tag === text) &&
					!/^@layout-outer\s+\S.{5,}/.test(rule.prev()?.text ?? "")
				)
					issue(file, line + rule.source.start.line, "普通控件自带外边距 " + text);
				if (padding && /^\.[\w-]+$/.test(text)) add(definitions, text.slice(1), file);
				if (!padding && !margin) continue;
				for (const name of classes) {
					for (const item of dynamic) {
						const { c } = item;
						if (!/^[\w*-]+$/.test(c) || !/[\w-]/.test(c) || !new RegExp("^" + c.replaceAll("*", "[\\w-]*") + "$").test(name))
							continue;
						track(item, name);
					}
				}
				styles.push({
					file,
					classes,
					text,
					line: line + rule.source.start.line,
					padding,
					margin,
					scoped,
					reason: rule.prev()?.type === "comment" && /^@layout-outer\s+\S.{5,}/.test(rule.prev().text),
				});
			}
		});
	}
	for (const { file, classes, text, line, padding, margin, scoped, reason } of styles) {
		const vue = file.endsWith(".vue");
		const local = (origin) => origin === file || (!vue && (links.get(file)?.has(origin) || scope(origin) === scope(file)));
		const deep = /:deep\(|::v-deep|:global\(/.test(text);
		for (const name of classes) {
			const own = [...(owners.get(name) ?? [])],
				roots = [...(rootsByClass.get(name) ?? [])];
			const calls = [...(passed.get(name) ?? [])];
			const indirect =
				(calls.some(local) || (!vue && !file.includes("/features/") && calls.length && !own.length)) && !own.includes(file);
			const ownStyle = [...(definitions.get(name) ?? [])].some((f) => own.includes(f) || own.some((o) => links.get(f)?.has(o)));
			const compound = () => rootNodes.some((node) => (!vue || node.file === file) && [...classes].every((c) => node.group.has(c)));
			// 未内置样式的原生元素由其独立样式表定义；已有组件样式时不能在别处重写。
			const foreign = own.length && !own.some(local) && (vue || ownStyle || (/\s[>+~]?\s*\./.test(text) && roots.length));
			if (
				padding &&
				(indirect ||
					((!/^(?:is-|has-)/.test(name) || classes.size === 1) && foreign && (!scoped || deep || roots.length)) ||
					(deep &&
						!own.some(local) &&
						(own.length ||
							calls.length ||
							(!/:deep\(\.el-/.test(text) && !templates.some((t) => t.file === file && t.html)))) ||
					(name.startsWith("ui-") && !/^src\/(features\/platform|base)\//.test(file)))
			)
				issue(file, line, "越界设置内边距 " + text);
			if (margin && !reason && roots.length && compound() && !/[ >+~]/.test(text.replace(/\([^()]*\)/g, "")))
				issue(file, line, "普通控件自带外边距 " + text);
		}
	}

	return [...errors];
}
// 随机命名确保新增功能无需修改检查器。通过相同的模板、样式和选择器解析路径验证。
function checkExamples() {
	const suffix = randomUUID().replaceAll("-", ""),
		tag = "New" + suffix,
		cls = "badge-" + suffix;
	const child = "src/features/demo/widgets/" + tag + ".vue";
	const parent = "src/features/demo/screens/Host.vue";
	const run = (attributes, css, rule = "") =>
		audit([
			[parent, "<template><" + tag + " " + attributes + " /></template><style scoped>" + css + "</style>"],
			[child, '<template><span class="' + cls + '"/></template><style>.' + cls + "{padding:4px;" + rule + "}</style>"],
		]);
	assert.deepEqual(run('class="place"', ".row{gap:8px;padding:10px}.place{margin-top:1px}"), []);
	const variable = '<script setup lang="ts">const size = {\n paddingBlock: "1rem"\n};const alias=size;</script>';
	assert.ok(
		audit([
			[parent, variable + "<template><" + tag + ' :style="alias"/></template>'],
			[child, "<template><button/></template>"],
		]).some((x) => x.includes("内联留白")),
	);
	assert.ok(
		audit([[child, '<template><button id="fresh"/></template><style scoped>#fresh{ margin-top:8px }</style>']]).some((x) =>
			x.includes("外边距"),
		),
	);
	for (const errors of [
		run("", "", "margin-inline:4px"),
		run('style="padding:0"', ""),
		run(':style="{paddingLeft: n}"', ""),
		run('class="place"', ".place{padding:1px}"),
		run(':class="{danger: selected}"', ".danger{padding-inline:0}"),
		run("", ".wrap :deep(." + cls + "){padding:0}"),
	])
		assert.ok(
			errors.some((x) => /内边距|内联留白|外边距/.test(x)),
			"未拦截新组件的间距越界",
		);
}
checkExamples();
