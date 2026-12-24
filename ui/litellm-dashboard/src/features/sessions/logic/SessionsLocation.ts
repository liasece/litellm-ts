import { localDateTime } from "../../platform/logic/DateTimeLogic";
import { parseLocalDateTime, type TimeRangeSelection } from "../../platform/logic/TimeRangeLogic";
import {
	SESSION_CLIENTS,
	SESSION_DETAIL_TABS,
	SESSION_HEALTH,
	SESSION_RANGES,
	SESSION_SIZES,
	SESSION_MULTI_KEYS,
	SESSION_SORTS,
	type SessionMultiKey,
	type SessionDetailTab,
	type SessionFilters,
	type SessionsLocation,
} from "../support/SessionsModels";

export function looksLikeSecret(value: string) {
	return /(?:\bsk-|Bearer\s|authorization\b|(?:password|api[_-]?key|secret|token|密钥|密码)\s*[=:]|eyJ[\w-]*\.)/i.test(value);
}

function readOption<T extends string>(value: string | null, choices: readonly T[]): T | undefined {
	return choices.find((choice) => choice === value);
}

export const SESSION_FILTER_MAX_VALUES = 100;
export const SESSION_FILTER_MAX_LENGTH = 512;

const choices: Partial<Record<SessionMultiKey, readonly string[]>> = {
	status: ["active", "idle"],
	health: SESSION_HEALTH,
	client: SESSION_CLIENTS,
};

export function validFilterText(value: string) {
	return Boolean(value.trim()) && value.length <= SESSION_FILTER_MAX_LENGTH && !value.includes("\0") && !looksLikeSecret(value);
}

// 精确值必须逐字匹配原始候选，包含条件和手动输入才去掉首尾空白。
export function normalizeSessionValue(key: string, value: string) {
	return key.endsWith("_exact") ? value : value.trim();
}

// 会话和团队 ID 可能就是长标识；仅对候选身份标签沿用接口的疑似凭据过滤。
export function validSessionLabel(value: string) {
	return validFilterText(value) && !/[a-z\d+/=]{32,}/i.test(value);
}

function allowedQueryValue(key: string, value: string) {
	return key.endsWith("_exact") || key === "key_alias" || key === "model" || key === "user"
		? validSessionLabel(value)
		: validFilterText(value);
}

// 链接里的查询和抽屉状态分开解析，打开详情或切换分支不触发整表重读。
export function readSessionsLocation(params: URLSearchParams): SessionsLocation {
	const filters: SessionFilters = {};
	for (const key of ["q", "team_id"] as const) {
		const value = params.get(key)?.trim();
		if (value && validFilterText(value)) filters[key] = value;
	}
	for (const key of SESSION_MULTI_KEYS) {
		const allowed = choices[key];
		const values = [
			...new Set(
				params
					.getAll(key)
					.map((value) => normalizeSessionValue(key, value))
					.filter((value) => allowedQueryValue(key, value) && (!allowed || allowed.includes(value))),
			),
		];
		if (values.length) filters[key] = values;
	}
	for (const suffix of SESSION_RANGES) {
		for (const prefix of ["min", "max"] as const) {
			const key = `${prefix}_${suffix}` as const;
			const value = params.get(key)?.trim();
			if (value && validBound(value, suffix === "spend" || suffix === "duration")) filters[key] = value;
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
		sort: readOption(params.get("sort"), SESSION_SORTS) ?? "last_seen",
		order: readOption(params.get("order"), ["asc", "desc"] as const) ?? "desc",
		detail: type && id && !looksLikeSecret(id) ? { group: { type, id }, branchId: branchId || undefined, tab } : undefined,
	};
}

export function validBound(value: string, allowDecimal: boolean) {
	return (
		value.length <= SESSION_FILTER_MAX_LENGTH &&
		(allowDecimal ? /^(?:\d+(?:\.\d*)?|\.\d+)$/ : /^\d+$/).test(value) &&
		Number.isFinite(Number(value)) &&
		(allowDecimal || Number.isSafeInteger(Number(value)))
	);
}

export function sessionsQuery(location: SessionsLocation) {
	const params = new URLSearchParams({ limit: String(location.limit) });
	for (const [key, value] of Object.entries(location.filters)) {
		if (!value) continue;
		for (const item of new Set((Array.isArray(value) ? value : [value]).map((raw) => normalizeSessionValue(key, raw)))) {
			if (allowedQueryValue(key, item)) params.append(key, item);
		}
	}
	if (location.sort && location.sort !== "last_seen") params.set("sort", location.sort);
	if (location.order === "asc") params.set("order", location.order);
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
	// Vue Router 会把数组序列化为重复同名参数。Object.fromEntries 会静默丢掉前几项。
	const query: Record<string, string | string[]> = {};
	for (const key of new Set(params.keys())) {
		const values = params.getAll(key);
		query[key] = values.length === 1 ? values[0] : values;
	}
	return query;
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
