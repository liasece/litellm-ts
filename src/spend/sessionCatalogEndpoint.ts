import type { Router } from "express";
import { registerRoute } from "../core/api/registerRoute";
import type { DrizzleDb } from "../core/db/Database";
import { listSessionCatalog, sessionCatalogOptions } from "../repositories/SessionCatalogRepository";
import { resolveSpendReadScope } from "./spendVisibility";
import { encodeCatalogCursor, parseCatalogFilters } from "./sessionCatalogFilters";
import { parsePersistedSessionGroupKey } from "./sessionGroup";
import { toIsoTimestamp } from "./spendManagementFormatters";

/**
 * 列表不输出密钥、分支归属维度或完整请求。
 * @param value - 首条可见请求的用户文本片段
 */
function title(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
		.replace(/\s+/g, " ")
		.trim();
	if (
		!trimmed ||
		/^(?:<|# |\[|\{|This session is being continued|This is an automatically generated checkpoint)/i.test(trimmed) ||
		/(?:\b(?:sk-|Bearer\s|authorization\b|password\b|api[_-]?key\b|secret\b|token[=:])|密钥|密码|[a-z\d_+/=-]{32,})/i.test(trimmed)
	) {
		return null;
	}
	return Array.from(trimmed).slice(0, 72).join("");
}

// 透传的模型名、别名和用户标识也可能被误填为凭据。只提供可直接精确筛选的值，
// 不使用 api_key、哈希或其他身份字段补齐缺失的别名。
function visibleLabels(values: unknown): string[] {
	if (!Array.isArray(values)) {
		return [];
	}
	return values.filter(
		(value): value is string =>
			typeof value === "string" &&
			value.length <= 512 &&
			!!value.trim() &&
			!/(?:\bsk-|Bearer\s|authorization\b|(?:password|api[_-]?key|secret|token|密钥|密码)\s*[=:]|[a-z\d+/=]{32,}|eyJ[\w-]*\.)/i.test(
				value,
			),
	);
}

/**
 * 注册会话列表。单独读取可见的在途请求，在同一个查询快照中与汇总叠加。
 * @param router - 日志管理路由
 * @param db - 日志数据库
 */
export function registerSessionCatalogRoute(router: Router, db: DrizzleDb): void {
	registerRoute(router, { method: "get", path: "/spend/logs/sessions/options" }, async (req, res) => {
		const { team } = parseCatalogFilters({ team_id: req.query.team_id });
		const scope = await resolveSpendReadScope(db, req.auth, team);
		const options = await sessionCatalogOptions(db, scope);
		res.setHeader("Cache-Control", "private, no-store");
		return {
			models: visibleLabels(options.models),
			aliases: visibleLabels(options.aliases),
			users: visibleLabels(options.users),
		};
	});
	registerRoute(router, { method: "get", path: "/spend/logs/sessions" }, async (req, res) => {
		const filters = parseCatalogFilters(req.query);
		const scope = await resolveSpendReadScope(db, req.auth, filters.team);
		const started = performance.now();
		const { rows, indexing } = await listSessionCatalog(db, scope, filters);
		const selected = rows.slice(0, filters.limit);
		const data = selected.map((r) => {
			const group = parsePersistedSessionGroupKey(r.session_key);
			if (!group) {
				throw new Error("Invalid persisted session group");
			}
			return {
				session_group_type: group.type,
				session_group_id: group.id,
				title: title(r.preview),
				clients: r.clients,
				models: visibleLabels(r.models),
				aliases: visibleLabels(r.aliases),
				owners: visibleLabels(r.owners),
				request_count: Number(r.request_count),
				branch_count: Number(r.branch_count),
				compression_count: Number(r.compression_count),
				total_tokens: Number(r.total_tokens),
				spend: Number(r.spend),
				first_seen: toIsoTimestamp(r.first_seen),
				last_seen: toIsoTimestamp(r.last_seen),
				active_count: Number(r.active_count),
				health: r.health,
				legacy: r.legacy,
				last_request_id: r.last_request_id,
			};
		});
		const last = selected.at(-1);
		res.setHeader("Cache-Control", "private, no-store");
		res.setHeader("Server-Timing", "sessions;dur=" + (performance.now() - started).toFixed(1));
		return {
			data: data,
			indexing: indexing,
			next_cursor: last && rows.length > filters.limit ? encodeCatalogCursor(filters, last) : null,
		};
	});
}
