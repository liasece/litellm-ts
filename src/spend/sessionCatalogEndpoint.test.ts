import express from "express";
import request from "supertest";
import type { DrizzleDb } from "../core/db/Database";
import * as catalog from "../repositories/SessionCatalogRepository";
import { registerSessionCatalogRoute } from "./sessionCatalogEndpoint";
import { parseCatalogFilters } from "./sessionCatalogFilters";
import { parseSessionPosition } from "./sessionPosition";

const path = "/spend/logs/sessions";
function app() {
	const router = express.Router();
	registerSessionCatalogRoute(router, {} as DrizzleDb);
	return express().use(router);
}
afterEach(() => jest.restoreAllMocks());

it("列表在无时区的 PostgreSQL 时间戳上仍按 UTC 翻页，且不返回内部字段和疑似凭据", async () => {
	const row = {
		session_key: "s:b",
		last_seen: "2026-12-24 02:00:01.001",
		preview: "token=fixture",
		owners: ["alice", "token=fixture"],
		aliases: ["task-lab", "sk-fixture"],
		models: ["test", "Bearer fixture"],
		api_key: "private",
		scope_id: "internal",
	};
	jest.spyOn(catalog, "listSessionCatalog").mockResolvedValue({ indexing: true, rows: [row, { ...row, session_key: "s:a" }] });
	const page = await request(app())
		.get(path + "?limit=1")
		.expect(200);
	expect(page.body.data).toHaveLength(1);
	expect(page.body.data[0]).toMatchObject({
		session_group_id: "b",
		title: null,
		owners: ["alice"],
		aliases: ["task-lab"],
		models: ["test"],
	});
	expect(JSON.stringify(page.body)).not.toMatch(/fixture|private|internal/);
	expect(parseSessionPosition(page.body.next_cursor, "cursor")).toEqual({
		requestId: "s:b",
		startTime: new Date("2026-12-24T02:00:01.001Z"),
	});
});

it("选项接口拒绝越权的团队，不向返回值写入疑似凭据或后台字段", async () => {
	const read = jest.spyOn(catalog, "sessionCatalogOptions").mockResolvedValue({
		models: ["demo", "sk-fixture"],
		aliases: ["task-lab", "1".repeat(64)],
		users: ["alice", "token=fixture"],
	});
	await request(app())
		.get(path + "/options?team_id=a&team_id=b")
		.expect(400);
	await request(app())
		.get(path + "/options?team_id=other")
		.expect(403);
	expect(read).not.toHaveBeenCalled();
	const response = await request(app())
		.get(path + "/options")
		.expect(200);
	expect(response.headers["cache-control"]).toContain("no-store");
	expect(response.body).toEqual({ models: ["demo"], aliases: ["task-lab"], users: ["alice"] });
});

it("接受重复参数和精确值，重复项去重，游标不能跨排序复用", async () => {
	const row = {
		session_key: "s:b",
		last_seen: "2026-12-24 02:00:01.001",
		preview: null,
		total_tokens: "9007199254740993",
		sort_value: "9007199254740993",
	};
	const read = jest
		.spyOn(catalog, "listSessionCatalog")
		.mockResolvedValue({ indexing: false, rows: [row, { ...row, session_key: "s:a" }] });
	const page = await request(app())
		.get(path)
		.query({
			limit: 1,
			sort: "total_tokens",
			order: "asc",
			client: ["Messages", "Chat", "Chat"],
			health: ["healthy", "split"],
			status: ["active", "idle"],
			user: ["alice", "bob"],
			key_alias_exact: ["a", "b"],
			model_exact: ["v1", "v2"],
			min_duration: "0.45",
			max_duration: "1",
		})
		.expect(200);
	expect(read.mock.calls[0]?.[2]).toMatchObject({
		client: ["Messages", "Chat"],
		health: ["healthy", "split"],
		status: ["active", "idle"],
		user: ["alice", "bob"],
		aliasExact: ["a", "b"],
		modelExact: ["v1", "v2"],
		duration: { min: 0.45, max: 1 },
	});
	const cursor = page.body.next_cursor;
	expect(parseCatalogFilters({ sort: "total_tokens", order: "asc", cursor }).cursor).toEqual({ key: "s:b", value: row.total_tokens });
	for (const query of [{ sort: "spend", order: "asc" }, { sort: "total_tokens" }, {}]) {
		await request(app())
			.get(path)
			.query({ ...query, cursor })
			.expect(400);
	}
	expect(read).toHaveBeenCalledTimes(1);
});

it.each([
	"limit=101",
	"cursor=bad",
	"team_id=a&team_id=b",
	"min_requests=5&max_requests=4",
	"max_spend=-1",
	"start_date=2026-12-24",
	"health=unknown",
	"health=split&health=unknown",
	"status=active&status=other",
	"model_exact=demo&model_exact=",
	"sort=models",
	"order=wrong",
	"min_duration=1.1&max_duration=1",
	"min_tokens=0.1",
	"max_compactions=-1",
	"model_exact=x&".repeat(101),
])("拒绝无效筛选 %s", async (query) => {
	const read = jest.spyOn(catalog, "listSessionCatalog");
	await request(app())
		.get(path + "?" + query)
		.expect(400);
	expect(read).not.toHaveBeenCalled();
});
