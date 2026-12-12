import { t } from "@/features/platform/i18n/Locale";
export { isLocalDateTime, localDateTime, subtractInterval } from "../../platform/logic/DateTimeLogic";

/** 日志 API 的 UTC 时间参数格式：`YYYY-MM-DD HH:mm:ss`，不带时区后缀。 */
export function utcApiDate(value: string | Date): string {
	const date = value instanceof Date ? value : new Date(value);
	if (!Number.isFinite(date.getTime())) throw new Error(t("Invalid log date range"));
	return date.toISOString().slice(0, 19).replace("T", " ");
}
