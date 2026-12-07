/**
 * 图片与文件的 data URL 处理。
 *
 * 各协议表达内联附件的方式不同：chat 用 image_url，messages 用 source.base64，
 * responses 用 input_image.image_url，Gemini 用 inlineData。转换器都从这里取裸数据，
 * 再按目标协议的形状重新包装。
 */

/**
 * 把普通字符串或 data URL 解析为媒体类型与裸数据。
 * @param url - 原始 URL
 */
export function parseDataUrl(url: string): { mediaType: string; data: string } | undefined {
	if (!url.startsWith("data:")) {
		return undefined;
	}
	const comma = url.indexOf(",");
	if (comma < 0) {
		return undefined;
	}
	const header = url.slice(5, comma);
	const data = url.slice(comma + 1);
	const base64 = header.endsWith(";base64");
	const mediaType = (base64 ? header.slice(0, -7) : header).split(";")[0] ?? "";
	if (!mediaType || !data) {
		return undefined;
	}
	return { mediaType: mediaType, data: data };
}

/**
 * 把 data URL 拆成内联数据；非 data URL 返回 undefined。
 * @param url - 图片/文件地址
 */
export function inlineDataOf(url: string): { mimeType: string; data: string } | undefined {
	const parsed = parseDataUrl(url);
	if (!parsed) {
		return undefined;
	}
	return { mimeType: parsed.mediaType, data: parsed.data };
}
