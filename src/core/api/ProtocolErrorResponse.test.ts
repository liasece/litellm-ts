import express from "express";
import request from "supertest";
import { ApiError } from "./ApiError";
import { sendProtocolError } from "./ProtocolErrorResponse";
import { createRequestTrace, runWithRequestTrace } from "../../observability/RequestTrace";

/**
 * 错误响应的 request id 契约。
 *
 * Anthropic 协议在错误体和 `request-id` 头里都给了 id，用户报错时通常只抄了这一个值。
 * 它必须等于请求轨迹的 trace id，否则访问日志、慢请求明细和错误行之间没有可用的关联键。
 */
describe("sendProtocolError request id", () => {
	it("复用请求轨迹的 id，而不是另生成一个", async () => {
		const trace = createRequestTrace("POST", "messages");
		const app = express();
		app.use((_req, _res, next) => runWithRequestTrace(trace, () => next()));
		app.post("/v1/messages", (req, res) => sendProtocolError(req, res, ApiError.badRequest("bad input")));
		const response = await request(app).post("/v1/messages").send({});
		expect(response.status).toBe(400);
		expect(response.headers["request-id"]).toBe(`req_${trace.id.replaceAll("-", "")}`);
		expect(response.body.request_id).toBe(response.headers["request-id"]);
	});

	it("没有轨迹时仍返回一个 request id", async () => {
		const app2 = express();
		app2.post("/v1/messages", (req, res) => sendProtocolError(req, res, ApiError.badRequest("bad input")));
		const response = await request(app2).post("/v1/messages").send({});
		expect(response.headers["request-id"]).toMatch(/^req_[0-9a-f]{32}$/);
	});
});
