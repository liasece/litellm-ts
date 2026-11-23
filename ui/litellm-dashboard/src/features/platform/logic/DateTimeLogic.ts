const pad = (value: number): string => String(value).padStart(2, "0");

/** 浏览器 `datetime-local` 使用的本地时间字符串（精确到分钟）。 */
export function localDateTime(date: Date = new Date()): string {
	return (
		date.getFullYear() +
		"-" +
		pad(date.getMonth() + 1) +
		"-" +
		pad(date.getDate()) +
		"T" +
		pad(date.getHours()) +
		":" +
		pad(date.getMinutes())
	);
}

/** 校验字符串确实是本地 `datetime-local` 值，而不只是长得像。 */
export function isLocalDateTime(value: string | null): value is string {
	if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return false;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) && localDateTime(date) === value;
}

/** 按自然日或固定时长回退；自然日跟随本地日历，跨越 DST 时仍落在同一钟点。 */
export function subtractInterval(value: number, unit: string, now: Date = new Date()): string {
	const multiplier = unit === "minutes" ? 60_000 : unit === "days" ? 86_400_000 : 3_600_000;
	if (unit === "days") {
		const date = new Date(now);
		date.setDate(date.getDate() - value);
		return localDateTime(date);
	}
	return localDateTime(new Date(now.getTime() - value * multiplier));
}
