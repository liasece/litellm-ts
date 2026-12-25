/**
 * 仅改写日志副本。保留路由和普通查询项的原始编码，兼容重复、编码过的参数名。
 * @param url - 客户端或上游请求地址
 */
export function redactLogUrl(url = ""): string {
	const start = url.indexOf("?");
	if (start < 0) {
		return url;
	}
	const query = url
		.slice(start + 1)
		.split("&")
		.map((part) => {
			const equals = part.indexOf("=");
			if (equals < 0) {
				return part;
			}
			const key = part.slice(0, equals);
			const decoded = new URLSearchParams(key + "=").keys().next().value;
			return decoded && /^(?:key|api[-_]?key|access_token|token|auth|authorization|signature|sig)$/i.test(decoded)
				? key + "=[REDACTED]"
				: part;
		});
	return url.slice(0, start + 1) + query.join("&");
}
