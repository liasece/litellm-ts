import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * 协议层的依赖边界。
 *
 * 规则：`src/protocol/**` 只能引用自己目录内的模块。协议层描述四种官方报文之间的
 * 翻译，它不该知道哪家供应商在用、凭据怎么刷新、请求怎么记账；这些都在订阅运行时、
 * 适配器和网关里。反过来，供应商的特殊要求表现为「方言 + 适配器钩子」，方言只给协议
 * 层一个 `base`，不把供应商概念带进来。
 *
 * 这条边界让 `pairs` 矩阵可以独立测试，也让「向下游只提供官方协议」这条产品约束有
 * 一个可以检查的落点：一旦有人在协议层里按供应商分叉，就从这里报错。
 */

/** 协议层根目录。 */
const PROTOCOL_DIR = join(process.cwd(), "src", "protocol");

/** 收集目录下所有 TypeScript 源文件；测试文件不参与，避免断言字符串被当成依赖。 */
function collectSources(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...collectSources(path));
		} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
			files.push(path);
		}
	}
	return files;
}

/** 依赖说明符：`from "x"` 与 `import("x")` 两种写法都算。 */
const SPECIFIERS = [/from\s+"([^"]+)"/g, /import\(\s*"([^"]+)"\s*\)/g];

describe("协议层依赖边界", () => {
	it("只引用 src/protocol 内部的模块", () => {
		const offenders: string[] = [];
		for (const file of collectSources(PROTOCOL_DIR)) {
			const source = readFileSync(file, "utf8");
			for (const pattern of SPECIFIERS) {
				for (const match of source.matchAll(pattern)) {
					const specifier = match[1] as string;
					if (!specifier.startsWith(".")) {
						continue;
					}
					const target = relative(join(PROTOCOL_DIR, ".."), resolve(file, "..", specifier));
					if (target.split(/[\\/]/)[0] !== "protocol") {
						offenders.push(`${relative(PROTOCOL_DIR, file)} -> ${specifier}`);
					}
				}
			}
		}
		expect(offenders).toEqual([]);
	});
});
