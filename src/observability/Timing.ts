/**
 * 两个时刻之差，任一缺失时返回 undefined，保留一位小数。
 * @param to - 结束时刻
 * @param from - 开始时刻
 */
export function diff1(to: number | undefined, from: number | undefined): number | undefined {
	if (to === undefined || from === undefined) {
		return undefined;
	}
	return round1(to - from);
}

/**
 * 保留一位小数，避免日志里出现浮点尾数。
 * @param value - 原始数值
 */
export function round1(value: number): number {
	return Math.round(value * 10) / 10;
}
