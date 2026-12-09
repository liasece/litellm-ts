import express from "express";
import request from "supertest";
import { registerRoute } from "./registerRoute";

jest.mock("../utils/logger", () => {
	const child = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
	const actual = jest.requireActual("../utils/logger");
	return { ...actual, createModuleLogger: () => child, __child: child };
});

const loggerMock = (jest.requireMock("../utils/logger") as { __child: { warn: jest.Mock; error: jest.Mock } }).__child;

/**
 * 构造抛出指定错误的 app。路由层只关心错误如何被记录，不关心具体响应体。
 * @param error - handler 抛出的错误
 */
function appThrowing(error: unknown): express.Express {
	const app = express();
	const router = express.Router();
	registerRoute(router, { method: "post", path: "/v1/messages" }, () => {
		throw error;
	});
	app.use(router);
	return app;
}

beforeEach(() => {
	loggerMock.warn.mockClear();
	loggerMock.error.mockClear();
});

describe("registerRoute 的错误分级", () => {
	it("客户端断开只记一行 warn，不写 error 与堆栈", async () => {
		await request(appThrowing(new DOMException("客户端在响应完成前断开连接（/v1/messages）", "AbortError")))
			.post("/v1/messages")
			.send({ model: "native-group" });

		expect(loggerMock.error).not.toHaveBeenCalled();
		expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("客户端在请求完成前断开连接"), {
			error: expect.stringContaining("AbortError"),
		});
	});

	it("真正的未知异常仍然记 error 并保留错误对象", async () => {
		const failure = new Error("native stream broke");
		await request(appThrowing(failure)).post("/v1/messages").send({ model: "native-group" });

		expect(loggerMock.error).toHaveBeenCalledWith(expect.stringContaining("路由处理异常"), { error: failure });
		expect(loggerMock.warn).not.toHaveBeenCalled();
	});
});
