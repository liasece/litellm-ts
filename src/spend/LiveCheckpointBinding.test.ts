import { bindLiveCheckpoint } from "./LiveCheckpointBinding";
import { getLiveResponse, resetLiveResponseRegistry } from "./LiveResponseRegistry";

describe("bindLiveCheckpoint", () => {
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
