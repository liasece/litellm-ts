import {
	createSessionTimelineImageToken,
	decodeSessionTimelineImage,
	findSessionTimelineImageSource,
	sessionTimelineImageHash,
	verifySessionTimelineImageToken,
} from "./sessionTimelineImageAssets";

const PAYLOAD = Buffer.from("timeline-image-bytes".repeat(80)).toString("base64");
const SOURCE = `data:image/png;base64,${PAYLOAD}`;

describe("sessionTimelineImageAssets", () => {
	it("签发并验证图片引用，过期或篡改后失效", () => {
		const token = createSessionTimelineImageToken("req-1", sessionTimelineImageHash(SOURCE), "image/png", 0);
		expect(verifySessionTimelineImageToken(token, 60_000)).toEqual({
			requestId: "req-1",
			contentHash: sessionTimelineImageHash(SOURCE),
			mimeType: "image/png",
			expiresAt: 2 * 60 * 60,
		});
		expect(verifySessionTimelineImageToken(token, 3 * 60 * 60 * 1000)).toBeNull();
		expect(verifySessionTimelineImageToken(`${token[0] === "A" ? "B" : "A"}${token.slice(1)}`, 60_000)).toBeNull();
		expect(verifySessionTimelineImageToken("not-a-token", 60_000)).toBeNull();
	});

	it("在嵌套负载中按摘要定位完整 data URI", () => {
		const token = verifySessionTimelineImageToken(
			createSessionTimelineImageToken("req-1", sessionTimelineImageHash(SOURCE), "image/png"),
		);
		expect(token).not.toBeNull();
		const payload = { messages: [{ content: [{ type: "input_image", image_url: `  ${SOURCE}  ` }] }] };
		expect(findSessionTimelineImageSource(payload, token!)).toBe(SOURCE);
	});

	it("为只保存 base64 的响应字段补回 data URI", () => {
		const token = verifySessionTimelineImageToken(
			createSessionTimelineImageToken("req-1", sessionTimelineImageHash(SOURCE), "image/png"),
		);
		expect(token).not.toBeNull();
		expect(findSessionTimelineImageSource({ response: { data: [{ b64_json: PAYLOAD }] } }, token!)).toBe(SOURCE);
	});

	it("解码栅格图片并拒绝不支持的类型", () => {
		expect(decodeSessionTimelineImage(SOURCE)).toEqual({
			mimeType: "image/png",
			bytes: Buffer.from("timeline-image-bytes".repeat(80)),
		});
		expect(decodeSessionTimelineImage("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
		expect(decodeSessionTimelineImage("https://example.test/image.png")).toBeNull();
	});
});
