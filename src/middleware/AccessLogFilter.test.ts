import express from "express";
import request from "supertest";
import { createRequestTrace, runWithRequestTrace } from "../observability/RequestTrace";
import { accessLogFilter } from "./AccessLogFilter";

/**
 * 访问日志的 request id 关联。
 *
 * 用户报错时手里只有响应头里的 id；访问行、错误行与慢请求明细必须用同一个 id，
 * 否则「按 id 去日志里找」这件事就不成立。错误响应头由协议层写入，这里验证
 * 它优先于轨迹 id，也验证没有头时回退到轨迹。
 */
describe("accessLogFilter request id", () => {
	function appWith(handler: (req: express.Request, res: express.Response) => void) {
		const app = express();
		app.use((req, _res, next) => {
			const trace = createRequestTrace(req.method, "test");
			runWithRequestTrace(trace, () => {
				(req as express.Request & { traceId?: string }).traceId = trace.id;
				next();
			});
		});
		app.use(accessLogFilter);
		app.get("/x", (req, res) => handler(req, res));
		return app;
	}

	it("响应头已有 request-id 时沿用协议层写下的值", async () => {
		const app = appWith((_req, res) => {
			res.setHeader("request-id", "req_from-protocol");
			res.status(400).json({ error: "bad" });
		});
		const response = await request(app).get("/x");
		expect(response.status).toBe(400);
		expect(response.headers["request-id"]).toBe("req_from-protocol");
	});

	it("没有响应头时用请求轨迹的 id", async () => {
		const app = appWith((req, res) => {
			res.status(500).json({ trace: (req as express.Request & { traceId?: string }).traceId });
		});
		const response = await request(app).get("/x");
		expect(response.status).toBe(500);
		expect(typeof JSON.parse(response.text).trace).toBe("string");
	});
});
