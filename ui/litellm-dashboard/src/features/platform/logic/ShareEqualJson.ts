function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function shareEqualJson(previous: unknown, next: unknown): unknown {
	if (previous === next) return previous;
	if (Array.isArray(previous) && Array.isArray(next)) {
		let unchanged = previous.length === next.length;
		const shared = next.map((value, index) => {
			const result = shareEqualJson(previous[index], value);
			if (result !== previous[index]) unchanged = false;
			return result;
		});
		return unchanged ? previous : shared;
	}
	if (isRecord(previous) && isRecord(next)) {
		const keys = Object.keys(next);
		let unchanged = Object.keys(previous).length === keys.length;
		const result: Record<string, unknown> = Object.create(null);
		for (const key of keys) {
			result[key] = shareEqualJson(previous[key], next[key]);
			if (result[key] !== previous[key] || !Object.hasOwn(previous, key)) unchanged = false;
		}
		return unchanged ? previous : result;
	}
	return next;
}
