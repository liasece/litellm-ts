import { ApiError, HTTP_STATUS } from "../core/api/ApiError";
import { SESSION_HEALTH_CODES } from "./sessionHealth";
import { encodeSessionPosition, parseSessionPosition } from "./sessionPosition";
import { toIsoTimestamp } from "./spendManagementFormatters";

const SORTS = ["last_seen", "request_count", "branch_count", "compression_count", "total_tokens", "spend", "duration"] as const;
type Sort = (typeof SORTS)[number];
type Ordering = { sort: Sort; order: "asc" | "desc" };

function invalid(name: string): never {
	throw new ApiError(HTTP_STATUS.BAD_REQUEST, "Invalid session filter: " + name);
}

function checkedText(key: string, value: unknown): string {
	if (typeof value !== "string" || !value.trim() || value.length > 512 || value.includes("\u0000")) {
		return invalid(key);
	}
	return value.trim();
}

function parseCursor(value: unknown, { sort, order }: Ordering) {
	if (value === undefined) {
		return null;
	}
	if (typeof value !== "string" || !/^[\w-]+$/.test(value)) {
		return invalid("cursor");
	}
	if (sort === "last_seen" && order === "desc") {
		const position = parseSessionPosition(value, "cursor");
		if (!position || position.requestId.includes("\u0000")) {
			return invalid("cursor");
		}
		return { key: position.requestId, value: position.startTime.toISOString() };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
	} catch {
		return invalid("cursor");
	}
	if (!parsed || typeof parsed !== "object") {
		return invalid("cursor");
	}
	const cursor = parsed as Record<string, unknown>;
	const { key, position } = cursor;
	if (
		cursor.sort !== sort ||
		cursor.order !== order ||
		typeof key !== "string" ||
		!key ||
		key.includes("\u0000") ||
		typeof position !== "string" ||
		position.length > 64
	) {
		return invalid("cursor");
	}
	if (sort === "last_seen") {
		if (!Number.isFinite(Date.parse(position)) || new Date(position).toISOString() !== position) {
			return invalid("cursor");
		}
	} else if (sort === "spend") {
		if (
			!/^-?\d+(?:\.\d+)?(?:e[+-]?\d{1,3})?$/i.test(position) ||
			!Number.isFinite(Number(position)) ||
			(Number(position) === 0 && /[1-9]/.test(position))
		) {
			return invalid("cursor");
		}
	} else if (!(sort === "duration" ? /^\d+(?:\.\d+)?$/ : /^-?\d+$/).test(position)) {
		return invalid("cursor");
	}
	return { key: key, value: position };
}

/**
 * 默认排序继续使用原时间游标。其他排序保留数据库返回的原始数字，避免大整数或费用舍入导致漏行。
 * @param ordering - 请求排序条件
 * @param row - 当前页尾行
 */
export function encodeCatalogCursor(
	{ sort, order }: Ordering,
	row: { session_key: string; last_seen: Date | string; sort_value?: string },
) {
	const position = sort === "last_seen" ? String(toIsoTimestamp(row.last_seen)) : row.sort_value;
	if (sort === "last_seen" && order === "desc") {
		return encodeSessionPosition({ startTime: new Date(String(position)), requestId: row.session_key });
	}
	return Buffer.from(JSON.stringify({ sort: sort, order: order, key: row.session_key, position: position })).toString("base64url");
}

/**
 * 同字段可重复选择，标量不接受重复参数。时间边界按最后活动时间应用。
 * @param query - 请求参数
 */
export function parseCatalogFilters(query: Record<string, unknown>) {
	const text = (key: string) => (query[key] === undefined ? undefined : checkedText(key, query[key]));
	const multiple = (key: string, allowed?: readonly string[]) => {
		const value = query[key];
		if (value === undefined) {
			return [];
		}
		const values = Array.isArray(value) ? value : [value];
		if (!values.length || values.length > 100) {
			return invalid(key);
		}
		const items = values.map((item) => {
			const trimmed = checkedText(key, item);
			return key.endsWith("_exact") && typeof item === "string" ? item : trimmed;
		});
		if (allowed && items.some((item) => !allowed.includes(item))) {
			return invalid(key);
		}
		return [...new Set(items)];
	};
	const number = (key: string, decimal = false) => {
		const value = text(key);
		if (value === undefined) {
			return undefined;
		}
		const n = Number(value);
		if (
			!(decimal ? /^(?:\d+(?:\.\d*)?|\.\d+)$/ : /^\d+$/).test(value) ||
			!Number.isFinite(n) ||
			(!decimal && !Number.isSafeInteger(n))
		) {
			return invalid(key);
		}
		return n;
	};
	const time = (key: string) => {
		const v = text(key);
		if (!v) {
			return undefined;
		}
		if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(v) || !Number.isFinite(Date.parse(v))) {
			return invalid(key);
		}
		return new Date(v);
	};
	const limit = number("limit") ?? 30;
	if (limit < 1 || limit > 100) {
		return invalid("limit");
	}
	const sort = text("sort") ?? "last_seen";
	const order = text("order") ?? "desc";
	const selected = SORTS.find((s) => s === sort);
	if (!selected || (order !== "asc" && order !== "desc")) {
		return invalid(!selected ? "sort" : "order");
	}
	const ordering: Ordering = { sort: selected, order: order };
	const bounds = (key: string, decimal = false) => {
		const min = number("min_" + key, decimal),
			max = number("max_" + key, decimal);
		if (min !== undefined && max !== undefined && min > max) {
			return invalid(key);
		}
		return { min: min, max: max };
	};
	const start = time("start_date"),
		end = time("end_date");
	if (start && end && start > end) {
		return invalid("start_date");
	}
	return {
		...ordering,
		limit: limit,
		cursor: parseCursor(query.cursor, ordering),
		team: text("team_id"),
		status: multiple("status", ["active", "idle"]),
		health: multiple("health", ["any", "healthy", ...SESSION_HEALTH_CODES]),
		q: text("q"),
		client: multiple("client"),
		model: multiple("model"),
		modelExact: multiple("model_exact"),
		alias: multiple("key_alias"),
		aliasExact: multiple("key_alias_exact"),
		user: multiple("user"),
		userExact: multiple("user_exact"),
		start: start,
		end: end,
		requests: bounds("requests"),
		branches: bounds("branches"),
		compactions: bounds("compactions"),
		tokens: bounds("tokens"),
		duration: bounds("duration", true),
		spend: bounds("spend", true),
	};
}
