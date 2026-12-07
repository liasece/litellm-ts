/**
 * 方言工厂的行为约束。
 *
 * 方言名会写进上游计划并被日志、测试引用，名字和 base 对不上时问题很难在运行期发现，
 * 所以在构造处就拦住。这里只验证这两条约定和返回值的不可变性，不重复 providers 侧
 * 的命名规则。
 */

import { wireDialect } from "./dialect";

describe("wireDialect", () => {
	it("按名字与协议构造方言", () => {
		const dialect = wireDialect("codex.responses", "responses");
		expect(dialect).toEqual({ name: "codex.responses", base: "responses" });
	});

	it("名字后缀与协议不一致时拒绝构造", () => {
		expect(() => wireDialect("codex.responses", "chat")).toThrow(/不一致/);
	});

	it("名字不符合供应商.协议形式时拒绝构造", () => {
		expect(() => wireDialect("responses", "responses")).toThrow(/不合法/);
		expect(() => wireDialect("Codex.Responses", "responses")).toThrow(/不合法/);
	});

	it("允许带连字符的供应商标识", () => {
		expect(wireDialect("opencode-go.chat", "chat").name).toBe("opencode-go.chat");
	});
});
