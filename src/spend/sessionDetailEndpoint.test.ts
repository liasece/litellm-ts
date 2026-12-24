import express from "express";
import request from "supertest";
import type { DrizzleDb } from "../core/db/Database";
import * as sessionDetail from "../repositories/SessionDetailRepository";
import { registerSessionDetailRoute } from "./sessionDetailEndpoint";
import { parseSessionPosition } from "./sessionPosition";

function detailApp() {
	const app = express();
	app.use((req, _res, next) => {
		req.auth = { user_role: "internal_user", user_id: "alice", api_key: "fixture" };
		next();
	});
	const router = express.Router();
	registerSessionDetailRoute(router, {} as DrizzleDb);
	app.use(router);
	return app;
}
const path = "/spend/logs/session/detail";

afterEach(() => jest.restoreAllMocks());

it("按可见页面末条时间和主键生成游标，时间戳统一为 UTC，分页不截断用量", async () => {
	const first = { request_id: "b", startTime: "2026-12-24T03:00:00.001", endTime: null };
	const extra = { request_id: "a", startTime: first.startTime, endTime: "2026-12-24T03:01:00" };
	const read = jest
		.spyOn(sessionDetail, "loadSessionDetail")
		.mockResolvedValueOnce({ requests: [first, extra], branches: [], usage: [first, extra], anomalies: [] })
		.mockResolvedValueOnce({ requests: [extra], branches: [], usage: [first, extra], anomalies: [] });
	const app = detailApp();
	const query = { session_group_type: "session_id", session_group_id: "abc", limit: 1, lineage_branch_id: "branch" };
	const page = await request(app).get(path).query(query).expect(200);
	expect(page.body.requests).toEqual([{ ...first, startTime: "2026-12-24T03:00:00.001Z" }]);
	expect(page.body.usage).toHaveLength(2);
	const cursor = { requestId: "b", startTime: new Date("2026-12-24T03:00:00.001Z") };
	expect(parseSessionPosition(page.body.next_cursor, "before")).toEqual(cursor);
	const tail = await request(app)
		.get(path)
		.query({ ...query, before: page.body.next_cursor })
		.expect(200);
	expect(read.mock.calls[1]?.[1]).toMatchObject({ sessionKey: "s:abc", branchId: "branch", before: cursor, limit: 1 });
	expect(tail.body.next_cursor).toBeNull();
	expect(tail.body.requests[0]?.request_id).toBe("a");
});

it.each([
	"limit=101",
	"limit=0",
	"limit=1&limit=2",
	"before=broken",
	"lineage_branch_id=",
	"team_id=A&team_id=B",
	"session_group_type=session_id",
])("拒绝无效或重复参数 %s，不扩大查询范围", async (params) => {
	const read = jest.spyOn(sessionDetail, "loadSessionDetail").mockResolvedValue(null);
	await request(detailApp())
		.get(path + "?session_id=abc&" + params)
		.expect(400);
	expect(read).not.toHaveBeenCalled();
});

it("不可见会话与不存在的会话统一返回 404", async () => {
	jest.spyOn(sessionDetail, "loadSessionDetail").mockResolvedValue(null);
	await request(detailApp()).get(path).query({ session_id: "unknown" }).expect(404);
});
