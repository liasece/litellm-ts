export const usageColors: Record<string, string> = {
	emerald: "#10b981",
	amber: "#f59e0b",
	gray: "#6b7280",
	lime: "#84cc16",
	yellow: "#eab308",
	cyan: "#06b6d4",
	blue: "#3b82f6",
	indigo: "#6366f1",
	green: "#22c55e",
	red: "#ef4444",
	purple: "#a855f7",
	violet: "#8b5cf6",
	fuchsia: "#d946ef",
	pink: "#ec4899",
	rose: "#f43f5e",
	orange: "#f97316",
};
export type ChartRow = Record<string, unknown>;
export function chartValue(row: ChartRow, path: string): unknown {
	if (Object.hasOwn(row, path)) return row[path];
	return path
		.split(".")
		.reduce<unknown>(
			(value, key) =>
				value && typeof value === "object" ? (Object.hasOwn(value, key) ? (value as ChartRow)[key] : undefined) : undefined,
			row,
		);
}
/**
 * 缓存命中率 = 缓存读取的 token ÷ 全部 token（输入 + 输出）。
 *
 * 分母取全部 token 而不是 prompt：Usage 页面把 Token 拆成输入、输出、缓存读取三段，
 * 三段之和就是 total，构成条里缓存段的占比与这里的命中率因此是同一个分母，读者不会
 * 看到“命中率 92%、但缓存只占九成”这种两个分母打架的读数。输出 token 不可能是缓存
 * 命中，所以它只稀释比例、不抬高命中率；这符合“这次流量里多少 token 是缓存省下来的”
 * 这个页面要回答的问题。
 *
 * @param read - 缓存读取 token 数
 * @param total - 全部 token 数（输入 + 输出）
 */
export function cacheHitRate(read: number, total: number): number {
	if (!Number.isFinite(read) || !Number.isFinite(total) || total <= 0) return 0;
	return Math.round(Math.min(Math.max(read / total, 0), 1) * 100);
}
