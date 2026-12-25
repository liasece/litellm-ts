import {
	getLiveResponse,
	liveResponseCount,
	publishLiveResponse,
	readLiveResponseSequence,
	readLiveResponseSnapshot,
	registerLiveResponse,
	resetLiveResponseRegistry,
	unregisterLiveResponse,
} from "./LiveResponseRegistry";

describe("LiveResponseRegistry", () => {
	afterEach(() => {
		resetLiveResponseRegistry();
	});

	it("登记后可以读到当前快照", () => {
		let text = "he";
		registerLiveResponse("req-1", () => ({ response: { text } }));

		expect(readLiveResponseSnapshot("req-1")).toEqual({ response: { text: "he" } });
		text = "hello";
		// 快照是闭包，读到的是调用瞬间的内容，不需要等 publish。
		expect(readLiveResponseSnapshot("req-1")).toEqual({ response: { text: "hello" } });
		expect(getLiveResponse("req-1")?.snapshot()).toEqual({ response: { text: "hello" } });
	});

	it("连续发布只保留最后一份完整快照，读取不消耗内容", () => {
		registerLiveResponse("req-1", () => null);
		publishLiveResponse("req-1", { response: { text: "a" } });
		publishLiveResponse("req-1", { response: { text: "ab" } });
		expect(getLiveResponse("req-1")?.latest).toEqual({ response: { text: "ab" } });
		expect(getLiveResponse("req-1")?.latest).toEqual({ response: { text: "ab" } });
	});

	it("发布序号单调递增，未登记时为 0", () => {
		expect(readLiveResponseSequence("req-seq")).toBe(0);
		registerLiveResponse("req-seq", () => null);
		expect(readLiveResponseSequence("req-seq")).toBe(0);

		publishLiveResponse("req-seq", { response: { text: "a" } });
		const first = readLiveResponseSequence("req-seq");
		publishLiveResponse("req-seq", { response: { text: "ab" } });
		const second = readLiveResponseSequence("req-seq");

		expect(first).toBeGreaterThan(0);
		expect(second).toBeGreaterThan(first);
	});

	it("未登记和注销后的发布均不创建新条目", () => {
		publishLiveResponse("req-late", { response: {} });
		expect(liveResponseCount()).toBe(0);
		registerLiveResponse("req-late", () => null);
		unregisterLiveResponse("req-late");
		publishLiveResponse("req-late", { response: {} });
		expect(readLiveResponseSnapshot("req-late")).toBeNull();
		expect(liveResponseCount()).toBe(0);
	});

	it("条目数超过上限时淘汰最早登记的请求，避免漏注销累积内存", () => {
		for (let index = 0; index < 70; index += 1) {
			registerLiveResponse(`req-${index}`, () => null);
		}

		expect(liveResponseCount()).toBe(64);
		expect(getLiveResponse("req-69")).toBeDefined();
		expect(getLiveResponse("req-0")).toBeUndefined();
	});

	it("重新登记同一请求会替换旧快照", () => {
		registerLiveResponse("req-1", () => ({ response: { text: "old" } }));
		registerLiveResponse("req-1", () => ({ response: { text: "new" } }));

		expect(liveResponseCount()).toBe(1);
		expect(readLiveResponseSnapshot("req-1")).toEqual({ response: { text: "new" } });
	});
});
