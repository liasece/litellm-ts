// 每个图标的构建地址不同。撤销预览或清空设置时分别还原，避免残留上次的站点图标。
const defaults = new WeakMap<HTMLLinkElement, string>();
export function applyThemeFavicon(url: string | null | undefined): void {
	for (const link of document.querySelectorAll<HTMLLinkElement>("link[rel~='icon'],link[rel='apple-touch-icon']")) {
		if (!defaults.has(link)) defaults.set(link, link.href);
		link.href = url || defaults.get(link) || link.href;
	}
}
