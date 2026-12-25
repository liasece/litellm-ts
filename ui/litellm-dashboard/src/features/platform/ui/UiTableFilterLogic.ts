import type { UiTableActiveFilter } from "../support/UiTableFilterModels";

/** 把行值规范成可比较文本；数组以空格连接，对象退化为 JSON 便于诊断。 */
function normalizedValue(value: unknown): string {
	if (value == null) return "";
	if (Array.isArray(value)) return value.map((item) => normalizedValue(item)).join(" ");
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

/** 判断行值是否满足筛选条件；空筛选值表示不过滤。 */
export function matchesTableFilter(value: unknown, filter: Pick<UiTableActiveFilter, "value" | "match">): boolean {
	const target = filter.value.trim().toLocaleLowerCase();
	if (!target) return true;
	const text = normalizedValue(value).toLocaleLowerCase();
	return filter.match === "exact" ? text === target : text.includes(target);
}

/**
 * 按显式字段读取行值并过滤；读取函数由调用方提供，避免把列定义耦合到具体行结构。
 *
 * 同一字段多选时条件之间是「任一命中」：用户勾选多个模型是想要并集，若按 AND 处理
 * 则两个值互斥，列表必然为空。不同字段之间仍然是 AND。
 */
export function filterRowsByFields<T>(
	rows: readonly T[],
	filters: readonly UiTableActiveFilter[],
	read: (row: T, key: string) => unknown,
): readonly T[] {
	const applicable = filters.filter((filter) => filter.value.trim());
	if (!applicable.length) return rows;
	const byKey = new Map<string, UiTableActiveFilter[]>();
	for (const filter of applicable) {
		const group = byKey.get(filter.key);
		if (group) group.push(filter);
		else byKey.set(filter.key, [filter]);
	}
	return rows.filter((row) =>
		[...byKey.values()].every((group) => group.some((filter) => matchesTableFilter(read(row, filter.key), filter))),
	);
}

/** 按点分路径读取字段；仅用于同一行内的显式字段，不展开业务对象。 */
export function readFilterPathValue(row: Record<string, unknown>, key: string): unknown {
	return key.split(".").reduce<unknown>((value, segment) => {
		if (value === null || typeof value !== "object") return undefined;
		return (value as Record<string, unknown>)[segment];
	}, row);
}
