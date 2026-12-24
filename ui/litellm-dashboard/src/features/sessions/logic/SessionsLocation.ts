import { localDateTime } from "../../platform/logic/DateTimeLogic";
import { parseLocalDateTime, type TimeRangeSelection } from "../../platform/logic/TimeRangeLogic";
import {
	SESSION_CLIENTS,
	SESSION_DETAIL_TABS,
	SESSION_HEALTH,
	SESSION_RANGES,
	SESSION_SIZES,
	SESSION_TEXT_FILTERS,
	type SessionDetailTab,
	type SessionFilters,
	type SessionsLocation,
} from "../support/SessionsModels";

export function looksLikeSecret(value: string) {
	return /^(?:sk-|bearer\s)/i.test(value.trim());
}

function readOption<T extends string>(value: string | null, choices: readonly T[]): T | undefined {
	return choices.find((choice) => choice === value);
}

// 链接里的查询和抽屉状态分开解析，打开详情或切换分支不触发整表重读。
export function readSessionsLocation(params: URLSearchParams): SessionsLocation {
	const filters: SessionFilters = {};
	for (const key of ["q", ...SESSION_TEXT_FILTERS] as const) {
		const value = params.get(key)?.trim();
		if (value && !looksLikeSecret(value)) filters[key] = value;
	}
	filters.status = readOption(params.get("status"), ["active", "idle"]);
	filters.health = readOption(params.get("health"), SESSION_HEALTH);
	filters.client = readOption(params.get("client"), SESSION_CLIENTS);
	for (const suffix of SESSION_RANGES) {
		for (const prefix of ["min", "max"] as const) {
			const key = `${prefix}_${suffix}` as const;
			const value = params.get(key)?.trim();
			if (value && validBound(value, suffix === "spend")) filters[key] = value;
		}
	}
	for (const key of ["start_date", "end_date"] as const) {
		const value = params.get(key);
		if (value && Number.isFinite(Date.parse(value))) filters[key] = new Date(value).toISOString();
	}
	const type = readOption(params.get("session_group_type"), ["session_id", "claude_code_user_id"] as const);
	const id = params.get("session_group_id")?.trim();
	const branchId = params.get("branch_id")?.trim();
	const tab: SessionDetailTab = readOption(params.get("tab"), SESSION_DETAIL_TABS) ?? "conversation";
	return {
		filters,
		limit: SESSION_SIZES.find((n) => n === Number(params.get("limit"))) ?? 30,
		cursor: params.get("cursor") || undefined,
		detail: type && id && !looksLikeSecret(id) ? { group: { type, id }, branchId: branchId || undefined, tab } : undefined,
	};
}

export function validBound(value: string, allowDecimal: boolean) {
	return (
		(allowDecimal ? /^(?:\d+(?:\.\d*)?|\.\d+)$/ : /^\d+$/).test(value) &&
		Number.isFinite(Number(value)) &&
		(allowDecimal || Number.isSafeInteger(Number(value)))
	);
}

export function sessionsQuery(location: SessionsLocation) {
	const params = new URLSearchParams({ limit: String(location.limit) });
	for (const [key, value] of Object.entries(location.filters)) {
		if (value?.trim() && !looksLikeSecret(value)) params.set(key, value.trim());
	}
	if (location.cursor) params.set("cursor", location.cursor);
	params.sort();
	return params;
}

export function sessionsUrl(location: SessionsLocation) {
	const params = sessionsQuery(location);
	if (location.limit === 30) params.delete("limit");
	const detail = location.detail;
	if (detail) {
		params.set("session_group_type", detail.group.type);
		params.set("session_group_id", detail.group.id);
		if (detail.branchId) params.set("branch_id", detail.branchId);
		if (detail.tab !== "conversation") params.set("tab", detail.tab);
	}
	return Object.fromEntries(params);
}

export function sessionTimeSelection(filters: SessionFilters): TimeRangeSelection {
	const { start_date: start, end_date: end } = filters;
	return {
		startTime: start ? localDateTime(new Date(start)) : "",
		endTime: end ? localDateTime(new Date(end)) : "",
		startUnbounded: !start,
		endUnbounded: !end,
		preset: !start && !end ? { value: 0, unit: "all" } : null,
	};
}

export function sessionTimeFilters(range: TimeRangeSelection): SessionFilters {
	return {
		start_date: range.startUnbounded ? undefined : parseLocalDateTime(range.startTime)?.toISOString(),
		end_date: range.endUnbounded ? undefined : parseLocalDateTime(range.endTime)?.toISOString(),
	};
}
