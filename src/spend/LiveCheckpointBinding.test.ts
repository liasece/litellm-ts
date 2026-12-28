import { bindLiveCheckpoint } from "./LiveCheckpointBinding";
import { getLiveResponse, resetLiveResponseRegistry } from "./LiveResponseRegistry";
import { StreamingCheckpointScheduler } from "./StreamingCheckpointScheduler";

describe("bindLiveCheckpoint", () => {
	it("保留实时详情的上游请求，流式进度比较不序列化历史图片", async () => {
		const image = { toJSON: jest.fn(() => "data:image/png;base64,history") };
		const upstream = { body: { input: [{ type: "input_image", image_url: image }] } };
		const snapshot = { upstream_request: upstream, response: { text: "a" } };
		const scheduler = new StreamingCheckpointScheduler(
			bindLiveCheckpoint(
				"images",
				() => snapshot,
				async () => undefined,
			),
		);
		await scheduler.flush();
		expect(getLiveResponse("images")?.latest).toBe(snapshot);
		await scheduler.flush();
		expect(scheduler.skippedUnchanged).toBe(1);
		await scheduler.dispose();
		expect(image.toJSON).not.toHaveBeenCalled();
	});

	afterEach(() => {
		resetLiveResponseRegistry();
	});

	it("同一请求重试后，旧流迟到的推送和清理不会覆盖新流", async () => {
		const persistOld = jest.fn().mockResolvedValue(undefined);
		const first = bindLiveCheckpoint("retry", () => ({ text: "old" }), persistOld);
		const next = bindLiveCheckpoint(
			"retry",
			() => ({ text: "new" }),
			async () => undefined,
		);
		await first.write({ text: "late" }, { final: false });
		expect(getLiveResponse("retry")?.latest).toBeNull();
		await first.write({ text: "old final" }, { final: true });
		expect(persistOld).not.toHaveBeenCalled();
		first.onDispose();
		await next.write({ text: "new" }, { final: false });
		expect(getLiveResponse("retry")?.latest).toEqual({ text: "new" });
		next.onDispose();
		expect(getLiveResponse("retry")).toBeUndefined();
	});

	it("流式过程中只发布到内存，final 才落库，dispose 注销", async () => {
		const persistFinal = jest.fn().mockResolvedValue(undefined);
		const binding = bindLiveCheckpoint("req-b", () => ({ response: { text: "a" } }), persistFinal);
		await binding.write({ response: { text: "a" } }, { final: false });

		expect(getLiveResponse("req-b")?.latest).toEqual({ response: { text: "a" } });
		expect(persistFinal).not.toHaveBeenCalled();

		await binding.write({ response: { text: "ab" } }, { final: true });

		expect(persistFinal).toHaveBeenCalledWith({ response: { text: "ab" } });
		expect(getLiveResponse("req-b")?.latest).toEqual({ response: { text: "ab" } });
		expect(binding.serialize()).toEqual({ response: { text: "a" } });
		expect(getLiveResponse("req-b")).toBeDefined();

		binding.onDispose();

		expect(getLiveResponse("req-b")).toBeUndefined();
	});
});
