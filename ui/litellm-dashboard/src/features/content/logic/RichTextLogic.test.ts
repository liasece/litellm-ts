import { describe, expect, it } from "vitest";
import { detectRichTextFormat } from "./RichTextLogic";

describe("detectRichTextFormat", () => {
	it("把以 HTML 文档或块级标签开头的输出识别为 HTML", () => {
		expect(detectRichTextFormat('<div class="answer"><table><tr><td>结论</td></tr></table></div>')).toBe("html");
		expect(detectRichTextFormat("  <!doctype html><html><body>正文</body></html>")).toBe("html");
		expect(detectRichTextFormat("<p>第一段</p>")).toBe("html");
	});

	it("把包含多个块级标签的混合输出识别为 HTML", () => {
		expect(detectRichTextFormat("结论如下：\n<table><tr><td>A</td></tr></table>\n<p>补充</p>")).toBe("html");
	});

	it("识别常见的 Markdown 结构", () => {
		expect(detectRichTextFormat("# 标题\n正文")).toBe("markdown");
		expect(detectRichTextFormat("- 第一项\n- 第二项")).toBe("markdown");
		expect(detectRichTextFormat("| 列 | 值 |\n| --- | --- |\n| A | 1 |")).toBe("markdown");
		expect(detectRichTextFormat("请看 [文档](https://example.com)。")).toBe("markdown");
		expect(detectRichTextFormat("**重点**内容")).toBe("markdown");
	});

	it("普通文本和数学比较不会被误判", () => {
		expect(detectRichTextFormat("x < 3 且 a > b")).toBe("plain");
		expect(detectRichTextFormat("这是一段普通文本。")).toBe("plain");
		expect(detectRichTextFormat("")).toBe("plain");
	});
});
