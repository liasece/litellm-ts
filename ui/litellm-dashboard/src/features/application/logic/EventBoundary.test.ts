import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * 前端源码里的进程内事件检查。
 *
 * 规则与后端同源（公司架构标准第一条）：同一页面内不用 `window.dispatchEvent` 或
 * 自建 on/emit 表做业务通信。浏览器自己产生的事件（用户输入、`resize`、
 * `visibilitychange`、`storage`、`AbortSignal`）和框架自身的组件 `$emit` 属于允许的
 * 那一类，不在这里被拦。
 *
 * 判定落在源码文本上，不运行界面：每条命中都要么在白名单里写明理由，要么就是新增的
 * 隐式调用。白名单只登记具体文件，不按目录整体豁免。
 */

/** 一条允许的命中。 */
export interface FrontendEventAllowance {
	/** 相对 `ui/litellm-dashboard` 的路径。 */
	readonly file: string;
	/** 命中的关键词。 */
	readonly keyword: string;
	/** 为什么它属于允许的那一类。 */
	readonly reason: string;
}

/** 关键词表：只覆盖「把调用关系藏进注册表」的写法。 */
export const frontendEventKeywords: Readonly<Record<string, RegExp>> = {
	EventEmitter: /\bEventEmitter\b/,
	"new EventTarget": /new\s+EventTarget\s*\(/,
	dispatchEvent: /\.dispatchEvent\s*\(/,
	"$emit(": /\$emit\s*\(/,
	"addEventListener(litellm": /addEventListener\(\s*["']litellm-/,
};

/**
 * 现有白名单。
 *
 * 组件对父级的 `$emit` 是 Vue 的框架机制（子传父），不是进程内总线；这里按文件登记，
 * 是因为关键词无法区分「组件事件」与「全局事件」，而组件事件不需要改。
 */
export const FRONTEND_EVENT_ALLOWANCES: readonly FrontendEventAllowance[] = [];

/** 界面目录。 */
const DASHBOARD_DIR = join(process.cwd());

/** 递归收集源码；测试文件与构建产物不参与。 */
function collectSources(directory: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (["node_modules", "out", "dist", "coverage", "tests"].includes(entry.name)) continue;
			files.push(...collectSources(path));
			continue;
		}
		if ((entry.name.endsWith(".ts") || entry.name.endsWith(".vue")) && !entry.name.includes(".test.")) {
			files.push(path);
		}
	}
	return files;
}

/** 一条命中。 */
export interface FrontendEventHit {
	readonly file: string;
	readonly line: number;
	readonly keyword: string;
	readonly text: string;
}

/** 扫描 `src/` 下的全部生产源码。 */
export function findFrontendEventKeywords(): FrontendEventHit[] {
	const hits: FrontendEventHit[] = [];
	for (const file of collectSources(join(DASHBOARD_DIR, "src"))) {
		const display = relative(DASHBOARD_DIR, file).split("\\").join("/");
		readFileSync(file, "utf8")
			.split("\n")
			.forEach((text, index) => {
				for (const [keyword, pattern] of Object.entries(frontendEventKeywords)) {
					if (pattern.test(text)) {
						hits.push({ file: display, line: index + 1, keyword: keyword, text: text.trim() });
					}
				}
			});
	}
	return hits;
}

describe("前端进程内事件", () => {
	const hits = findFrontendEventKeywords();
	const allowed = new Set(FRONTEND_EVENT_ALLOWANCES.map((item) => `${item.file}\u0000${item.keyword}`));

	it("扫描到了界面源码", () => {
		// 目录改名时不要让下面的断言在空集合上通过。
		expect(hits.length).toBeGreaterThan(0);
	});

	it("没有用全局自定义事件做页面内通信", () => {
		const unexplained = hits
			.filter((hit) => hit.keyword === "dispatchEvent" || hit.keyword.startsWith("addEventListener(litellm"))
			.filter((hit) => !allowed.has(`${hit.file}\u0000${hit.keyword}`))
			.map((hit) => `${hit.file}:${hit.line} [${hit.keyword}] ${hit.text}`);
		expect(unexplained).toEqual([]);
	});

	it("没有通用事件总线", () => {
		const buses = hits
			.filter((hit) => ["EventEmitter", "new EventTarget"].includes(hit.keyword))
			.filter((hit) => !allowed.has(`${hit.file}\u0000${hit.keyword}`))
			.map((hit) => `${hit.file}:${hit.line} [${hit.keyword}] ${hit.text}`);
		expect(buses).toEqual([]);
	});

	it("白名单没有过期条目", () => {
		const keys = new Set(hits.map((hit) => `${hit.file}\u0000${hit.keyword}`));
		const stale = FRONTEND_EVENT_ALLOWANCES.filter((item) => !keys.has(`${item.file}\u0000${item.keyword}`)).map(
			(item) => `${item.file} [${item.keyword}]`,
		);
		expect(stale).toEqual([]);
	});
});
