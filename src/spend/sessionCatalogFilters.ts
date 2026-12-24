import { ApiError, HTTP_STATUS } from "../core/api/ApiError";
import { SESSION_HEALTH_CODES } from "./sessionHealth";
import { parseSessionPosition } from "./sessionPosition";

function invalid(name: string): never {
	throw new ApiError(HTTP_STATUS.BAD_REQUEST, "Invalid session filter: " + name);
}

/**
 * 限定单值、数值范围和显式时区，时间边界按最后活动时间应用。
 * @param query - 请求参数
 */
export function parseCatalogFilters(query: Record<string, unknown>) {
	const text = (key: string) => {
		const value = query[key];
		if (value === undefined) {
			return undefined;
		}
		if (typeof value !== "string" || !value.trim() || value.length > 512 || value.includes("\u0000")) {
			return invalid(key);
		}
		return value.trim();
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
	const status = text("status"),
		health = text("health");
	if (status && status !== "active" && status !== "idle") {
		return invalid("status");
	}
	if (health && health !== "any" && !SESSION_HEALTH_CODES.some((k) => k === health)) {
		return invalid("health");
	}
	const bounds = (key: string) => {
		const min = number("min_" + key, key === "spend"),
			max = number("max_" + key, key === "spend");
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
		limit: limit,
		cursor: parseSessionPosition(query.cursor, "cursor"),
		team: text("team_id"),
		status: status,
		health: health,
		q: text("q"),
		client: text("client"),
		model: text("model"),
		alias: text("key_alias"),
		user: text("user"),
		start: start,
		end: end,
		requests: bounds("requests"),
		branches: bounds("branches"),
		spend: bounds("spend"),
	};
}
