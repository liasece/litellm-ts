import { describe, expect, it } from "vitest";
import type { LogEntry } from "../support/LogsModels";
import {
	formatTps,
	localLogTime,
	logStatusView,
	modelIdentity,
	tpsMetrics,
	tokenDataPending,
	tokenUsageTooltip,
} from "./LogsPresentationLogic";

function log(overrides: Partial<LogEntry> = {}): LogEntry {
	return {
		request_id: "req-1",
		call_type: "acompletion",
		api_key: "key",
		spend: 0,
		total_tokens: 0,
		prompt_tokens: 0,
		completion_tokens: 0,
		startTime: "2026-11-23T00:00:00Z",
		endTime: "2026-11-23T00:00:01Z",
		model: "MiniMax-M3",
		...overrides,
	} as LogEntry;
}

describe("modelIdentity 执行模型", () => {
	it("优先采用列表下发的 upstream_model，而不是仍带别名的请求模型", () => {
		const identity = modelIdentity(
			log({
				upstream_model: "MiniMax-M3.1-Flash",
				metadata: { resolved_model_group: "MiniMax-M3" },
				proxy_server_request: { upstream_request: { body: { model: "MiniMax-M3" } } },
			}),
		);
		expect(identity.executed).toBe("MiniMax-M3.1-Flash");
	});

	it("没有 upstream_model 时采用服务端最终解析的模型组", () => {
		const identity = modelIdentity(
			log({
				metadata: { resolved_model_group: "MiniMax-M3.1-Flash" },
				proxy_server_request: { upstream_request: { body: { model: "MiniMax-M3" } } },
			}),
		);
		expect(identity.executed).toBe("MiniMax-M3.1-Flash");
	});

	it("没有 resolved_model_group 时取 alias 解析链的末项", () => {
		const identity = modelIdentity(
			log({
				metadata: {
					model_resolution_chain: [
						{
							fallback_index: 0,
							input_model: "MiniMax-M3",
							resolved_model: "MiniMax-M3.1-Flash",
							resolution_path: ["MiniMax-M3", "minimax-latest-anthropic", "MiniMax-M3.1-Flash"],
						},
					],
				},
			}),
		);
		expect(identity.executed).toBe("MiniMax-M3.1-Flash");
	});

	it("详情里有上游正文时用正文，历史行两者都缺失时才回退请求模型", () => {
		expect(
			modelIdentity(
				log({
					proxy_server_request: { upstream_request: { body: { model: "MiniMax-M3.1-Flash" } } },
				}),
			).executed,
		).toBe("MiniMax-M3.1-Flash");
		expect(modelIdentity(log()).executed).toBe("MiniMax-M3");
	});
});

describe("logStatusView 状态映射", () => {
	it("aborted 单独呈现为 Aborted，不合并到 Success", () => {
		expect(logStatusView(log({ metadata: { status: "aborted" } }))).toEqual({ label: "Aborted", color: "warning" });
	});

	it("failure、in_progress 与默认成功各有自己的标签与颜色", () => {
		expect(logStatusView(log({ metadata: { status: "failure" } }))).toEqual({ label: "Failure", color: "error" });
		expect(logStatusView(log({ status: "in_progress" }))).toEqual({ label: "In Progress", color: "processing" });
		expect(logStatusView(log())).toEqual({ label: "Success", color: "success" });
	});

	it("排队中的在途行显示 Queued，即使详情侧仍标记为活跃也不误报为 In Progress", () => {
		const queued = log({ status: "in_progress", metadata: { status: "queued" } });
		expect(logStatusView(queued)).toEqual({ label: "Queued", color: "processing" });
		expect(logStatusView(queued, true)).toEqual({ label: "Queued", color: "processing" });
	});

	it("详情侧的实时进行中状态优先于行内已结算状态", () => {
		expect(logStatusView(log(), true).label).toBe("In Progress");
	});
});

describe("localLogTime 本地时区显示", () => {
	it("把 UTC 时刻换成本地钟点，不直接显示后端下发的时刻", () => {
		// 浏览器时区由测试进程决定，所以断言换算关系而不是固定字符串。
		const text = localLogTime("2026-11-07T02:00:00.000Z");
		const local = new Date("2026-11-07T02:00:00.000Z");
		expect(text).toContain(String(local.getFullYear()));
		expect(text).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);
		expect(text.startsWith(`${String(local.getMonth() + 1).padStart(2, "0")}/`)).toBe(true);
	});

	it("带毫秒时保留亚秒位，供详情对上下游日志", () => {
		expect(localLogTime("2026-11-07T02:00:00.123Z", true)).toMatch(/\.\d{3}$/);
	});

	it("时间缺失或非法时给占位符，不抛异常", () => {
		expect(localLogTime(undefined)).toBe("-");
		expect(localLogTime(null)).toBe("-");
		expect(localLogTime("not-a-time")).toBe("Invalid time");
	});
});

describe("tokenUsageTooltip 三段用量说明", () => {
	it("没有缓存写入时只说明三段读法", () => {
		expect(tokenUsageTooltip({ cacheRead: 0, creation: 0, input: 320, output: 180 })).toBe("Cache read + input / output");
	});

	it("有缓存写入时补一行说明它已含在输入里", () => {
		expect(tokenUsageTooltip({ cacheRead: 12000, creation: 3000, input: 13000, output: 800 })).toBe(
			"Cache read + input / output\nCache creation: 3,000 (included in input)",
		);
	});
});

describe("tpsMetrics 分母口径", () => {
	/** 首字前 1 秒读 2000 个输入 token，首字后 2 秒生成 200 个输出 token。 */
	const streamed = log({
		prompt_tokens: 2000,
		completion_tokens: 200,
		total_tokens: 2200,
		completionStartTime: "2026-11-23T00:00:01Z",
		endTime: "2026-11-23T00:00:03Z",
	});

	it("输入除以首字等待、输出除以生成时间，不共用总耗时", () => {
		const metrics = tpsMetrics(streamed);
		expect(metrics?.input.value).toBeCloseTo(2000, 6);
		expect(metrics?.input.seconds).toBeCloseTo(1, 6);
		expect(metrics?.output?.value).toBeCloseTo(100, 6);
		expect(metrics?.output?.seconds).toBeCloseTo(2, 6);
	});

	it("上游缓冲到最后一刻才写出时整格不显示，避免把交付毛刺当成速度", () => {
		expect(
			tpsMetrics(
				log({
					prompt_tokens: 100,
					completion_tokens: 100,
					startTime: "2026-11-23T00:00:00Z",
					completionStartTime: "2026-11-23T00:00:04.99Z",
					endTime: "2026-11-23T00:00:05Z",
				}),
			),
		).toBeNull();
	});

	it("输出不足 20 token 时只给输入 TPS", () => {
		const metrics = tpsMetrics(log({ ...streamed, completion_tokens: 10 }));
		expect(metrics?.output).toBeNull();
		expect(metrics?.input.value).toBeCloseTo(2000, 6);
	});

	it("上游把整段回答缓冲到最后才写出时整格不显示", () => {
		expect(
			tpsMetrics(
				log({
					prompt_tokens: 100,
					completion_tokens: 100,
					startTime: "2026-11-23T00:00:00Z",
					completionStartTime: "2026-11-23T00:00:04.990Z",
					endTime: "2026-11-23T00:00:05Z",
				}),
			),
		).toBeNull();
	});
});

describe("formatTps 展示格式", () => {
	it("四舍五入到整数，不显示小数", () => {
		expect(formatTps(1234.4)).toBe("1,234");
		expect(formatTps(1234.5)).toBe("1,235");
		expect(formatTps(999.5)).toBe("1,000");
		expect(formatTps(12.6)).toBe("13");
	});

	it("整数也带千分位，保留 0", () => {
		expect(formatTps(0)).toBe("0");
		expect(formatTps(1000)).toBe("1,000");
		expect(formatTps(1234567)).toBe("1,234,567");
	});
});

describe("tokenDataPending 占位用量", () => {
	it("在途请求的三段占位 0 视为无数据", () => {
		expect(tokenDataPending(log({ status: "in_progress" }))).toBe(true);
		expect(tokenDataPending(log({ status: "in_progress", metadata: { status: "queued" } }))).toBe(true);
	});

	it("在途请求已经拿到部分用量时按实测显示", () => {
		expect(tokenDataPending(log({ status: "in_progress", prompt_tokens: 120, completion_tokens: 30 }))).toBe(false);
	});

	it("已结算请求即使 token 为 0 也不是占位", () => {
		expect(tokenDataPending(log())).toBe(false);
	});
});
