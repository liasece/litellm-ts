import { describe, expect, it, vi } from "vitest";
import type { MessagePart } from "../support/PrettyMessagesModels";
import { messageImageSource } from "./SessionTimelineImageLogic";

vi.mock("../../platform/support/ApiEnvironmentSupport", () => ({ getApiBaseUrl: () => "https://proxy.test" }));

function imagePart(data: unknown, text?: string): MessagePart {
	return { kind: "image", label: "Image", data, text };
}

describe("messageImageSource", () => {
	it("把服务端图片引用拼成当前 API base 下的地址", () => {
		expect(messageImageSource(imagePart({ imageRef: "a.b", mimeType: "image/png" }))).toBe(
			"https://proxy.test/spend/logs/session/image/a.b",
		);
	});

	it("继续支持小图 data URI 与 http 地址", () => {
		expect(messageImageSource(imagePart({ src: "data:image/png;base64,abc" }))).toBe("data:image/png;base64,abc");
		expect(messageImageSource(imagePart(undefined, "https://example.test/a.png"))).toBe("https://example.test/a.png");
	});

	it("不把真正截断的日志当图片地址", () => {
		expect(messageImageSource(imagePart({ truncated: true }, "图片数据在日志入库时被截断，无法显示。"))).toBeUndefined();
	});
});
