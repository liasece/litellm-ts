import express from "express";
import request from "supertest";
import type { DrizzleDb } from "../core/db/Database";
import * as catalog from "../repositories/SessionCatalogRepository";
import { registerSessionCatalogRoute } from "./sessionCatalogEndpoint";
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
		owners: ["private"],
		scope_id: "internal",
	};
	jest.spyOn(catalog, "listSessionCatalog").mockResolvedValue({ indexing: true, rows: [row, { ...row, session_key: "s:a" }] });
	const page = await request(app())
		.get(path + "?limit=1")
		.expect(200);
	expect(page.body.data).toHaveLength(1);
	expect(page.body.data[0]).toMatchObject({ session_group_id: "b", title: null });
	expect(JSON.stringify(page.body)).not.toMatch(/fixture|private|internal/);
	expect(parseSessionPosition(page.body.next_cursor, "cursor")).toEqual({
		requestId: "s:b",
		startTime: new Date("2026-12-24T02:00:01.001Z"),
	});
});
it.each([
	"limit=101",
	"cursor=bad",
	"team_id=a&team_id=b",
	"min_requests=5&max_requests=4",
	"max_spend=-1",
	"start_date=2026-12-24",
	"health=unknown",
])("拒绝无效筛选 %s", async (query) => {
	const read = jest.spyOn(catalog, "listSessionCatalog");
	await request(app())
		.get(path + "?" + query)
		.expect(400);
	expect(read).not.toHaveBeenCalled();
});
