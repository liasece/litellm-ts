/**
 * 读取任意 JSON 值的窄化工具。
 *
 * 转换器拿到的请求体来自网络，字段形状不可信；这里只做类型窄化，不做语义判断。
 */

/**
 * 读取对象；数组、null 与原始值返回 undefined。
 * @param value - 任意值
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * 读取对象数组中的对象元素。
 * @param value - 待读取值
 */
export function asRecordArray(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const result: Record<string, unknown>[] = [];
	for (const item of value) {
		const record = asRecord(item);
		if (record !== undefined) {
			result.push(record);
		}
	}
	return result;
}

/**
 * 按候选键读取字符串。
 * @param record - 源对象
 * @param keys - 候选键
 */
export function stringAt(record: Record<string, unknown> | undefined, ...keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = record?.[key];
		if (typeof value === "string") {
			return value;
		}
	}
	return undefined;
}

/**
 * 按候选键读取数字。
 * @param record - 源对象
 * @param keys - 候选键
 */
export function numberAt(record: Record<string, unknown> | undefined, ...keys: readonly string[]): number | undefined {
	for (const key of keys) {
		const value = record?.[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			return value;
		}
	}
	return undefined;
}

/**
 * 按候选键读取布尔值。
 * @param record - 源对象
 * @param keys - 候选键
 */
export function booleanAt(record: Record<string, unknown> | undefined, ...keys: readonly string[]): boolean | undefined {
	for (const key of keys) {
		const value = record?.[key];
		if (typeof value === "boolean") {
			return value;
		}
	}
	return undefined;
}

/**
 * 按候选键读取对象。
 * @param record - 源对象
 * @param keys - 候选键
 */
export function recordAt(record: Record<string, unknown> | undefined, ...keys: readonly string[]): Record<string, unknown> | undefined {
	for (const key of keys) {
		const value = asRecord(record?.[key]);
		if (value !== undefined) {
			return value;
		}
	}
	return undefined;
}

/**
 * 按候选键读取数组。
 * @param record - 源对象
 * @param keys - 候选键
 */
export function arrayAt(record: Record<string, unknown> | undefined, ...keys: readonly string[]): unknown[] | undefined {
	for (const key of keys) {
		const value = record?.[key];
		if (Array.isArray(value)) {
			return value;
		}
	}
	return undefined;
}

/**
 * 判断是否为非空字符串。
 * @param value - 任意值
 */
export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}
