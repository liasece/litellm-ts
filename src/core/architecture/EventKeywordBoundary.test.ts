import { join } from "node:path";
import { collectSourceGraph, type SourceGraph } from "./SourceImportGraph";

/**
 * 门禁：同一进程内不用事件或消息通知机制（公司架构标准第一条）。
 *
 * 这条规则不是「不准出现 Event 这个词」：DOM 用户输入、`AbortSignal`、`process.on`
 * 都是平台给的事件，WebSocket 与 SSE 是跨端通道，Vue 的组件 `$emit` 是框架自身的
 * 父子通信。真正要拦的是「把调用关系藏进注册表」的写法：通用事件总线、注册表式回调、
 * 自建 on/emit 表。
 *
 * 判定分三步，全部落在源码文本上，不需要运行：
 *
 * 1. 关键词命中：`EventEmitter`、`new EventTarget()`、`dispatchEvent`、`emit(`、
 *    `publish(`、`subscribe(`、`listeners`、`subscribers`、`$emit`、`AppStorage`。
 * 2. 白名单：每条都写明为什么它属于允许的那一类，只登记具体位置，不按目录整体豁免。
 * 3. 白名单只能变短：条目对应的一次性用法删掉后必须同时删条目，否则这条门禁会退化成
 *    「所有历史违规永久合法」。
 *
 * 只检查生产代码。测试里用 `EventEmitter` 造替身、用 `emit` 驱动假流是正常的，
 * 把它们算进来只会逼人给测试加噪音豁免。
 */

/** 一条允许的命中。 */
export interface EventAllowance {
	/** 相对仓库根的路径。 */
	readonly file: string;
	/** 命中的关键词，与 `eventKeywords` 的名字一致。 */
	readonly keyword: string;
	/** 为什么它属于允许的那一类；不写「历史遗留」。 */
	readonly reason: string;
}

/**
 * 关键词表：名字 → 匹配式。
 *
 * 匹配式只认代码位置，不认注释与字符串里的普通词；`\b` 边界避免 `submitted`
 * 命中 `emit` 这类误报。
 */
export const eventKeywords: Readonly<Record<string, RegExp>> = {
	EventEmitter: /\bEventEmitter\b/,
	"new EventTarget": /new\s+EventTarget\s*\(/,
	dispatchEvent: /\.dispatchEvent\s*\(/,
	"emit(": /(?<![\w.$])emit\s*\(/,
	"publish(": /(?<![\w.$])publish\s*\(/,
	"subscribe(": /(?<![\w.$])subscribe\s*\(/,
	listeners: /\blisteners\b/,
	subscribers: /\bsubscribers\b/,
	"$emit": /\$emit\s*\(/,
	AppStorage: /\bAppStorage\b/,
};

/**
 * 现有白名单。每一项都是「关键词命中的是允许的形态」，不是「还没改」。
 *
 * 登记「还没改」会在条目到期后继续留着，最终没人知道哪条是真的例外；真正的债务应
 * 写成注释里的 TODO 并尽快改掉，而不是登记成永久的允许。
 */
export const EVENT_ALLOWANCES: readonly EventAllowance[] = [
	{
		file: "src/spend/LiveResponseRegistry.ts",
		keyword: "listeners",
		reason: "进程内实时快照的订阅表：接收方是 WebSocket 连接，属于传输层注册表；业务层只拿到只读快照与只写端口。多副本时需要替换成共享通道，那时由装配点决定实现。",
	},
	{
		file: "src/spend/spendLogChangeFeed.ts",
		keyword: "listeners",
		reason: "日志列表变化总线：订阅方只有 WebSocket 推送这一处（见 logUpdatesWebSocket.ts），业务层只调用 publish 而不登记自己，属于传输层注册表的最小形态。",
	},

	{
		file: "src/protocol/pairs/chat-to-responses/request.ts",
		keyword: "emit(",
		reason: "局部闭包 emit 把消息段推进当前请求的 input 数组，接收方就是同一函数里的数组，没有注册表。",
	},
	{
		file: "src/providers/GeminiProvider.ts",
		keyword: "emit(",
		reason: "局部变量 emit 是流式翻译器的闭包函数名，不是事件注册：它把翻译出的帧逐个 yield 给当前请求，接收方就在同一处。",
	},
	{
		file: "src/subscriptions/native/bridge.ts",
		keyword: "emit(",
		reason: "同上：流式桥接内部的局部 emit 闭包，把协议转换结果写进当前请求的输出，没有接收方注册表。",
	},
];

/** 一行命中；行号用于直接跳到现场。 */
export interface EventHit {
	readonly file: string;
	readonly line: number;
	readonly keyword: string;
	readonly text: string;
}

/**
 * 扫描一棵源码树，返回全部关键词命中。
 * @param graph - 源码树
 */
export function findEventKeywords(graph: SourceGraph): EventHit[] {
	const hits: EventHit[] = [];
	for (const file of graph.files) {
		const lines = graph.sourceOf(file).split("\n");
		lines.forEach((text, index) => {
			for (const [keyword, pattern] of Object.entries(eventKeywords)) {
				if (pattern.test(text)) {
					hits.push({ file: graph.display(file), line: index + 1, keyword: keyword, text: text.trim() });
				}
			}
		});
	}
	return hits;
}

describe("架构边界：进程内事件机制", () => {
	const graph = collectSourceGraph({ root: process.cwd(), directory: "src" });
	const allowed = new Set(EVENT_ALLOWANCES.map((item) => `${item.file}\u0000${item.keyword}`));

	it("生产代码里的关键词命中都被逐条说明", () => {
		const unexplained = findEventKeywords(graph)
			.filter((hit) => !allowed.has(`${hit.file}\u0000${hit.keyword}`))
			.map((hit) => `${hit.file}:${hit.line} [${hit.keyword}] ${hit.text}`);
		expect(unexplained).toEqual([]);
	});

	it("白名单没有过期条目", () => {
		// 命中消失后条目还在，说明这份清单已经不能证明任何事，必须随之删除。
		const hits = new Set(findEventKeywords(graph).map((hit) => `${hit.file}\u0000${hit.keyword}`));
		const stale = EVENT_ALLOWANCES.filter((item) => !hits.has(`${item.file}\u0000${item.keyword}`)).map(
			(item) => `${item.file} [${item.keyword}]`,
		);
		expect(stale).toEqual([]);
	});

	it("每条白名单都写了理由", () => {
		expect(EVENT_ALLOWANCES.filter((item) => item.reason.trim().length < 10).map((item) => item.file)).toEqual([]);
	});

	it("源码树里确实有文件被扫描", () => {
		expect(graph.files.length).toBeGreaterThan(100);
		expect(join(process.cwd(), "src")).toBe(graph.root + "/src");
	});
});
