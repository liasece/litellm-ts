import DOMPurify from "dompurify";

export type RichTextFormat = "html" | "markdown" | "plain";

const HTML_BLOCK_TAG =
	/<\/?(?:html|head|body|div|p|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|ul|ol|li|dl|dt|dd|h[1-6]|section|article|header|footer|main|aside|nav|pre|blockquote|figure|figcaption|details|summary|form|fieldset|legend|address|hr|br|img|a|strong|em|b|i|u|s|del|ins|mark|small|sub|sup|code|span)\b[^>]*>/gi;
const HTML_START = /^\s*(?:<!doctype\s+html\b|<!--|<\?xml\b)/i;
const MARKDOWN_PATTERNS = [
	/^#{1,6}\s+\S/m,
	/^```/m,
	/^~~~[^\n]*$/m,
	/^\s*[-*+]\s+\S/m,
	/^\s*\d+[.)]\s+\S/m,
	/^\s*>\s+\S/m,
	/^\s*\|.+\|\s*$/m,
	/\[[^\]\n]+\]\([^)\n]+\)/,
	/!\[[^\]\n]*\]\([^)\n]+\)/,
	/\*\*[^*\n]+\*\*/,
	/__[^_\n]+__/,
	/`[^`\n]+`/,
	/^ {0,3}(?:\*\s*){3,}$/m,
	/^ {0,3}(?:-\s*){3,}$/m,
	/^ {0,3}(?:_\s*){3,}$/m,
];

/**
 * 判断一段输出是否值得进入富文本渲染和“原文”切换。
 *
 * HTML 先于 Markdown 判断，因为 HTML 里也会出现 `*`、`_`、`|` 等字符。只认真正
 * 的标签/文档开头，或者出现多个块级标签，避免把 `a < b`、`<3` 这类普通文本误判。
 * @param source - 模型或工具返回的原始文本
 */
export function detectRichTextFormat(source: string): RichTextFormat {
	const text = source.trim();
	if (!text) {
		return "plain";
	}
	if (HTML_START.test(text)) {
		return "html";
	}
	const tags = text.match(HTML_BLOCK_TAG) ?? [];
	if (tags.length > 0 && (tags.length >= 2 || /^\s*</.test(text))) {
		return "html";
	}
	if (MARKDOWN_PATTERNS.some((pattern) => pattern.test(text))) {
		return "markdown";
	}
	return "plain";
}

const ALLOWED_TAGS = [
	"a",
	"abbr",
	"address",
	"article",
	"aside",
	"b",
	"blockquote",
	"br",
	"caption",
	"cite",
	"code",
	"col",
	"colgroup",
	"dd",
	"del",
	"details",
	"dfn",
	"div",
	"dl",
	"dt",
	"em",
	"figcaption",
	"figure",
	"footer",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"i",
	"img",
	"ins",
	"kbd",
	"li",
	"main",
	"mark",
	"nav",
	"ol",
	"p",
	"pre",
	"q",
	"s",
	"samp",
	"section",
	"small",
	"span",
	"strong",
	"sub",
	"summary",
	"sup",
	"table",
	"tbody",
	"td",
	"tfoot",
	"th",
	"thead",
	"time",
	"tr",
	"u",
	"ul",
	"var",
];
const ALLOWED_ATTR = [
	"align",
	"alt",
	"cite",
	"colspan",
	"datetime",
	"headers",
	"height",
	"href",
	"open",
	"rel",
	"reversed",
	"rowspan",
	"scope",
	"span",
	"src",
	"start",
	"target",
	"title",
	"type",
	"valign",
	"width",
];

/**
 * 清洗模型生成的 HTML 后再交给 `v-html`。
 *
 * 允许常见的文档结构、表格和链接，去掉脚本、表单、样式、iframe、SVG 等可执行或可
 * 覆盖界面的内容；同时去掉 class/id/style，避免日志内容借用应用自身的 CSS 或锚点。
 * 外部链接统一新窗口打开并加 `noopener noreferrer`，图片延迟加载。
 * @param source - 原始 HTML
 * @returns 可安全渲染的 HTML 字符串
 */
export function sanitizeRichHtml(source: string): string {
	const clean = String(
		DOMPurify.sanitize(source, {
			ALLOWED_TAGS: ALLOWED_TAGS,
			ALLOWED_ATTR: ALLOWED_ATTR,
			ALLOW_DATA_ATTR: false,
			FORBID_TAGS: [
				"style",
				"script",
				"iframe",
				"object",
				"embed",
				"form",
				"input",
				"button",
				"textarea",
				"select",
				"option",
				"svg",
				"math",
				"video",
				"audio",
				"source",
				"track",
				"canvas",
			],
			FORBID_ATTR: ["style", "class", "id"],
		}),
	);
	const template = document.createElement("template");
	template.innerHTML = clean;
	for (const link of template.content.querySelectorAll("a[href]")) {
		link.setAttribute("target", "_blank");
		link.setAttribute("rel", "noopener noreferrer");
	}
	for (const image of template.content.querySelectorAll("img[src]")) {
		image.setAttribute("loading", "lazy");
		image.setAttribute("decoding", "async");
	}
	return template.innerHTML;
}
