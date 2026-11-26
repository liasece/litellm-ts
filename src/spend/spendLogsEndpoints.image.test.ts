import express from "express";
import request from "supertest";
import { buildUiSpendLogDetail } from "./UiLogDetail";
import { createSessionTimelineImageToken, sessionTimelineImageHash } from "./sessionTimelineImageAssets";
import { registerSessionTimelineImageEndpoint } from "./spendLogsEndpoints";

jest.mock("./UiLogDetail", () => ({ buildUiSpendLogDetail: jest.fn() }));

const imageBytes = Buffer.from("timeline-image-bytes");
const source = `data:image/png;base64,${imageBytes.toString("base64")}`;
const token = createSessionTimelineImageToken("req-image", sessionTimelineImageHash(source), "image/png");
const mockedDetail = buildUiSpendLogDetail as jest.MockedFunction<typeof buildUiSpendLogDetail>;

describe("session timeline image endpoint", () => {
	const app = express();
	registerSessionTimelineImageEndpoint(app, {} as never);

	beforeEach(() => {
		mockedDetail.mockReset();
	});

	it("凭签名引用返回原始图片字节", async () => {
		mockedDetail.mockResolvedValue({ messages: [{ content: [{ image_url: source }] }] });
		const response = await request(app)
			.get(`/spend/logs/session/image/${encodeURIComponent(token)}`)
			.expect(200);
		expect(response.headers["content-type"]).toMatch(/^image\/png/);
		expect(response.headers["cache-control"]).toContain("private");
		expect(response.body).toEqual(imageBytes);
	});

	it("无效引用与找不到图片都返回 404", async () => {
		await request(app).get("/spend/logs/session/image/not-a-token").expect(404);
		mockedDetail.mockResolvedValue({ messages: [] });
		await request(app)
			.get(`/spend/logs/session/image/${encodeURIComponent(token)}`)
			.expect(404);
	});
});
