import { t } from "@/features/platform/i18n/Locale";
export const ERROR_CODE_OPTIONS: { label: string; value: string }[] = [
	{
		get label() {
			return t("400 - Bad Request");
		},
		value: "400",
	},
	{
		get label() {
			return t("401 - Invalid Authentication");
		},
		value: "401",
	},
	{
		get label() {
			return t("403 - Permission Denied");
		},
		value: "403",
	},
	{
		get label() {
			return t("404 - Not Found");
		},
		value: "404",
	},
	{
		get label() {
			return t("408 - Request Timeout");
		},
		value: "408",
	},
	{
		get label() {
			return t("422 - Unprocessable Entity");
		},
		value: "422",
	},
	{
		get label() {
			return t("429 - Rate Limited");
		},
		value: "429",
	},
	{
		get label() {
			return t("500 - Internal Server Error");
		},
		value: "500",
	},
	{
		get label() {
			return t("502 - Bad Gateway");
		},
		value: "502",
	},
	{
		get label() {
			return t("503 - Service Unavailable");
		},
		value: "503",
	},
	{
		get label() {
			return t("529 - Overloaded");
		},
		value: "529",
	},
];

/** Call types that represent MCP tool invocations (shared across columns, index, drawer). */
export const MCP_CALL_TYPES = ["call_mcp_tool", "list_mcp_tools"];

/** Call types that represent agent/A2A requests (e.g. asend_message). */
export const AGENT_CALL_TYPES = ["asend_message"];

/**
 * 时间范围「不过滤」档位：`unit` 为 `all` 时不向服务端发送 start_date，
 * 列表按时间倒序取第一页，翻页与总数覆盖全部历史。
 */
export const ALL_TIME_INTERVAL = {
	get label() {
		return t("All Time");
	},
	value: 0,
	unit: "all",
} as const;

export function isAllTimeInterval(interval: { value: number; unit: string }): boolean {
	return interval.unit === ALL_TIME_INTERVAL.unit;
}

export const QUICK_SELECT_OPTIONS: { label: string; value: number; unit: string }[] = [
	{ label: ALL_TIME_INTERVAL.label, value: ALL_TIME_INTERVAL.value, unit: ALL_TIME_INTERVAL.unit },
	{
		get label() {
			return t("Last 15 Minutes");
		},
		value: 15,
		unit: "minutes",
	},
	{
		get label() {
			return t("Last Hour");
		},
		value: 1,
		unit: "hours",
	},
	{
		get label() {
			return t("Last 4 Hours");
		},
		value: 4,
		unit: "hours",
	},
	{
		get label() {
			return t("Last 24 Hours");
		},
		value: 24,
		unit: "hours",
	},
	{
		get label() {
			return t("Last 7 Days");
		},
		value: 7,
		unit: "days",
	},
];

export const LIVE_TAIL_INTERVAL_OPTIONS = [
	{
		get label() {
			return t("Off");
		},
		value: 0,
	},
	{ label: "2s", value: 2_000 },
	{ label: "10s", value: 10_000 },
	{ label: "30s", value: 30_000 },
	{ label: "1m", value: 60_000 },
	{ label: "5m", value: 300_000 },
] as const;

export type LiveTailIntervalMs = (typeof LIVE_TAIL_INTERVAL_OPTIONS)[number]["value"];

export const DEFAULT_LIVE_TAIL_INTERVAL_MS: LiveTailIntervalMs = 10_000;

export function isLiveTailIntervalMs(value: number): value is LiveTailIntervalMs {
	return LIVE_TAIL_INTERVAL_OPTIONS.some((option) => option.value === value);
}

export const LOGS_PAGE_SIZE_OPTIONS = [100, 200, 500, 1_000] as const;
export const DEFAULT_LOGS_PAGE_SIZE = LOGS_PAGE_SIZE_OPTIONS[0];
