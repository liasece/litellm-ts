import assert from "node:assert/strict";
import test from "node:test";
import { audit } from "./CheckArchitecture.mjs";
const check = (source, file = "src/features/nested/report/stores/Report.ts") => audit(new Map([[file, source]]));
test("资源封装和嵌套功能可以通过，渲染层没有请求能力", () => {
	assert.deepEqual(
		check(
			'import {requestJson} from "@/features/gateway/data/Requests";export function list(){return requestJson("/list")}',
			"src/features/nested/report/data/Reports.ts",
		),
		[],
	);
	assert.deepEqual(check('import {list} from "../data/Reports";export const refresh=()=>list()'), []);
	assert.deepEqual(check('import { computed } from "vue"; const value=computed(()=>1);', "src/features/platform/ui/useTable.ts"), []);
});
test("阻止替代路径、别名、间接转发、闭包、动态加载和模板绕过", () => {
	for (const source of [
		'import { read as list } from "../api/Reports"',
		'import "@/features/gateway/data/Requests"',
		'export * from "../api/Reports"',
		'void import("../api/Reports")',
		'require("../api/Reports")',
		'import.meta.glob("../api/*.ts")',
		'import("prefix"+name)',
		'const f=window["fetch"]',
		"const {fetch:send}=globalThis",
		"const client=new XMLHttpRequest()",
		"new WebSocket(url)",
		"type X={request:(path:string)=>Promise<unknown>}",
		'api.get("/list")',
		"result.read(()=>api.users(q))",
		'new CustomEvent("load")',
	])
		assert.ok(check(source).length, source);
	assert.ok(check("export const send=fetch", "src/features/more/support/helper.js").length);
	assert.ok(check('export {requestJson as call} from "@/features/gateway/data/Requests"', "src/features/a/data/Domain.ts").length);
	assert.ok(
		check(
			'import {requestJson as read} from "@/features/gateway/data/Requests";export const call=read',
			"src/features/a/data/Domain.ts",
		).length,
	);
	assert.ok(check('<template><button @click="fetch(url)"/></template>', "src/features/b/ui/Widget.vue").length);
	assert.ok(check("fetch(url)", "public/deveco-login-helper.mjs").length);
	assert.ok(check('import mitt from "mitt"').length);
	assert.ok(check('data.read("/user/list")').length);
	assert.ok(check("export function query(path:string){return requestJson(path)}", "src/features/x/data/Foo.ts").length);
	assert.ok(check('const image=base+"/get_image"').length);
	assert.ok(check('const users="/user/list?"+query').length);
	assert.ok(check("navigator.sendBeacon(url)", "src/runtime/start.mjs").length);
});
test("检查类型反向边、平台引用、视口读取和循环", () => {
	assert.ok(check('import type { User } from "@/features/identity/support/User"', "src/features/platform/ui/types.ts").length);
	assert.ok(check("const w=window.innerWidth").length);
	assert.ok(check('import "../ui/Card.vue"').length);
	assert.ok(
		audit(
			new Map([
				["src/a.ts", 'export * from "./b"'],
				["src/b.ts", 'import "./a"'],
			]),
		).some((v) => v.includes("循环依赖")),
	);
});

test("业务布局只安排子项，不能越过公共组件边界重写内边距", () => {
	const css = "src/features/example/ui/Members.css",
		vue = "src/features/example/ui/Members.vue";
	assert.deepEqual(check(".row{display:flex;gap:8px;padding:12px}.ui-card .own-label{padding-block:2px}", css), []);
	assert.deepEqual(check(".ui-tag{padding:2px}", "src/features/platform/ui/styles/Tags.css"), []);
	for (const rule of [".row .ui-tag", ".own, .row :deep(.ui-card__body)", ".ui-label.field", ".row :is(.item,.ui-input)"]) {
		assert.ok(check("@media(max-width:600px){" + rule + "{padding-inline:0}}", css).length, rule);
	}
	assert.ok(check('<template><UiTag style="padding:0"/></template>', vue).length);
	assert.ok(check('<template><UiTag :style="{paddingLeft: size}"/></template>', vue).length);
	assert.deepEqual(check('<template><div style="padding:8px"><UiTag/></div></template>', vue), []);
});
test("模板传给控件的静态类名也受内边距边界约束", () => {
	const files = new Map([
		["src/features/example/ui/Things.css", ".wrap .panel {padding-block:0} .panel > .own {padding: 4px}"],
		["src/features/example/ui/Things.vue", '<template><ui-card class="wide panel" /></template>'],
		["src/features/another/ui/Also.css", ".panel {padding:1em}"],
	]);
	assert.equal(audit(files).length, 1);
	assert.equal(audit(new Map([...files].reverse())).length, 1);
});
