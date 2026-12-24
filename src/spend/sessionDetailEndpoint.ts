import type { Router } from "express";
import { ApiError, HTTP_STATUS } from "../core/api/ApiError";
import { registerRoute } from "../core/api/registerRoute";
import type { DrizzleDb } from "../core/db/Database";
import { loadSessionDetail } from "../repositories/SessionDetailRepository";
import { parseSessionGroupQuery, sessionGroupKey } from "./sessionGroup";
import { encodeSessionPosition, parseSessionPosition, sessionPositionFromRow } from "./sessionPosition";
import { toIsoTimestamp } from "./spendManagementFormatters";
import { resolveSpendReadScope } from "./spendVisibility";

function optionalText(value: unknown, name: string): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string" || !value.trim()) {
		throw new ApiError(HTTP_STATUS.BAD_REQUEST, "invalid " + name);
	}
	return value.trim();
}

function normalizeTime(row: Record<string, unknown>) {
	return { ...row, startTime: toIsoTimestamp(row.startTime), ...("endTime" in row ? { endTime: toIsoTimestamp(row.endTime) } : {}) };
}

/**
 * 会话面板读取标量明细、费用、分叉及异常依据。权限与现有会话时间线完全相同。
 * @param router - 管理路由
 * @param db - 日志数据库
 */
export function registerSessionDetailRoute(router: Router, db: DrizzleDb): void {
	registerRoute(router, { method: "get", path: "/spend/logs/session/detail" }, async (req) => {
		const group = parseSessionGroupQuery(req.query);
		const team = optionalText(req.query.team_id, "team_id");
		const branch = optionalText(req.query.lineage_branch_id, "lineage_branch_id");
		const before = parseSessionPosition(req.query.before, "before");
		const raw = optionalText(req.query.limit, "limit") ?? "50";
		if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 100) {
			throw new ApiError(HTTP_STATUS.BAD_REQUEST, "limit must be between 1 and 100");
		}
		const limit = Number(raw);
		const scope = await resolveSpendReadScope(db, req.auth, team);
		const detail = await loadSessionDetail(db, {
			sessionKey: sessionGroupKey(group),
			visibility: scope.settled,
			activeVisibility: scope.active,
			before: before,
			branchId: branch,
			limit: limit,
		});
		if (!detail) {
			throw new ApiError(HTTP_STATUS.NOT_FOUND, "Session not found");
		}
		const requests = detail.requests.slice(0, limit).map(normalizeTime);
		const cursor = detail.requests.length > limit ? sessionPositionFromRow(requests.at(-1), "startTime", "request_id") : null;
		return {
			branches: detail.branches,
			requests: requests,
			next_cursor: cursor ? encodeSessionPosition(cursor) : null,
			usage: detail.usage.map(normalizeTime),
			anomalies: detail.anomalies.map(normalizeTime),
		};
	});
}
