/**
 * 类目槽位：每天一格，柱子在格子里居中，绘图区左右各留一段内边距。
 *
 * 柱状图与合并图共用这份计算。两边的槽位必须严格一致，否则合并图下面的流量带会和上面的
 * 柱子错开半个格子，读者会以为它们说的不是同一天。
 */

/** 绘图区左右各留的内边距；横向排行榜没有类目轴，传 0。 */
export const usagePlotPadding = 20;

/**
 * 把一段绘图区切成类目槽位。
 * @param start - 绘图区起点（横排是 top，竖排是 left）
 * @param extent - 绘图区长度（横排是 plotHeight，竖排是 plotWidth）
 * @param count - 类目数量
 * @param padding - 两端留白，见 usagePlotPadding
 */
export function usageSlotCenters(start: number, extent: number, count: number, padding: number = usagePlotPadding) {
	const band = Math.max(0, (extent - 2 * padding) / Math.max(1, count));
	return { band, centers: Array.from({ length: count }, (_, index) => start + padding + band * (index + 0.5)) };
}

/**
 * 一根柱子的宽度。
 *
 * 槽位两侧各留 10% 空隙，组与组之间再让出 4px；剩下的按组数均分并向下取整，相邻同色柱子
 * 之间才不会因为亚像素缝隙露出底色。
 * @param band - 槽位宽度
 * @param groups - 同一槽位并排几组柱子；堆叠时只有一组
 * @param gap - 组间距
 */
export function usageBarSize(band: number, groups: number, gap = 4) {
	const categoryGap = band * 0.1;
	const available = (band - 2 * categoryGap - gap * (groups - 1)) / groups;
	return Math.max(0, Math.floor(available));
}
