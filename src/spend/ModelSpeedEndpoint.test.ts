/**
 * Speed 页面数据源（/global/model_speed）契约测试
 *
 * 守住五件会直接影响页面的约定：
 * 1. TPS 平均值按生成秒数加权，TPS 与 TTFT 分位数均逐请求计算；
 * 2. 单个时段样本少于 3 个请求时按「没有数据」处理——不画点，也不计入模型级平均；
 * 3. 有调用但没有可用数据点的模型（图片生成、检索工具、样本始终不足）必须单独列出，
 *    不能从页面上悄悄消失；
 * 4. 同一模型由不同供应商执行时按「模型 × 供应商」分成独立序列，速度不能混算；
 *    cliproxy 历史行按模型前缀归一成真实供应商，避免同名卡片重复；
 * 5. 非法时区 / 区间 / 粒度返回 400，internal_user 只能看到自己的调用。
 */

import express from "express";
import request from "supertest";
import type { NextFunction, Request, Response } from "express";
import { ApiError } from "../core/api/ApiError";
import type { UserAPIKeyAuth } from "../types/auth";
import {
	addDays,
	buildModelSpeedReport,
	clipSpeedBuckets,
	currentDayInTimeZone,
	parseSpeedDateRange,
	parseSpeedTimeZone,
	registerModelSpeedEndpoints,
	resolveSpeedBucket,
	speedProviderIdentity,
	type SpeedAggregateRow,
} from "./ModelSpeedEndpoint";

const OPTIONS = {
	startDate: "2026-10-27",
	endDate: "2026-11-02",
	bucket: "hour" as const,
	timezone: "Asia/Shanghai",
	buckets: ["2026-11-02T00:00:00.000Z", "2026-11-02T01:00:00.000Z"],
};

/** 把 Drizzle SQL 片段里的列名、字符串与绑定值摊平成可断言文本 */
function describeSql(value: unknown): string {
	const out: string[] = [];
	const visited = new WeakSet<object>();
	const walk = (node: unknown): void => {
		if (node === null || node === undefined) {
			return;
		}
		if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
			out.push(String(node));
			return;
		}
		if (typeof node !== "object" || visited.has(node as object)) {
			return;
		}
		visited.add(node as object);
		const record = node as Record<string, unknown>;
		if (Array.isArray(record.queryChunks)) {
			walk(record.queryChunks);
		}
		if (typeof record.name === "string") {
			out.push("col:" + record.name);
		}
		for (const [key, child] of Object.entries(record)) {
			if (key === "decoder" || key === "table" || key === "config") {
				continue;
			}
			walk(child);
		}
	};
	walk(value);
	return out.join(" ");
}

interface FakeDbHandle {
	readonly db: unknown;
	/** 已捕获的 SQL 文本，包含两条来源与时间轴查询 */
	readonly sqlText: () => string;
}

/** 最小 Drizzle 替身：只保留本端点用到的 execute 入口 */
function createFakeDb(rows: readonly SpeedAggregateRow[], axis: readonly { bucket_start: string }[]): FakeDbHandle {
	const statements: string[] = [];
	return {
		db: {
			execute: (query: unknown) => {
				const text = describeSql(query);
				statements.push(text);
				return Promise.resolve({ rows: text.includes("generate_series") ? axis : rows });
			},
		},
		sqlText: () => statements.join("\n"),
	};
}

function createApp(
	auth: UserAPIKeyAuth,
	rows: readonly SpeedAggregateRow[] = [],
	axis: readonly { bucket_start: string }[] = [],
): { app: express.Express; handle: FakeDbHandle } {
	const handle = createFakeDb(rows, axis);
	const app = express();
	app.use((req: Request, _res: Response, next: NextFunction) => {
		req.auth = auth;
		next();
	});
	const router = express.Router();
	registerModelSpeedEndpoints(router, handle.db as never);
	app.use(router);
	app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
		if (error instanceof ApiError) {
			res.status(error.statusCode).json({ error: { message: error.message } });
			return;
		}
		res.status(500).json({ error: { message: "unexpected" } });
	});
	return { app, handle };
}

const ADMIN_AUTH: UserAPIKeyAuth = { user_id: "admin-user", user_role: "proxy_admin" } as UserAPIKeyAuth;

describe("buildModelSpeedReport", () => {
	it("按模型聚合时间序列并按平均输出 TPS 降序排列", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T01:00:00.000Z",
				model: "fast",
				provider: "minimax",
				calls: 10,
				requests: 8,
				output_tokens: 8000,
				generation_seconds: 80,
				p50_tps: 90,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "fast",
				provider: "minimax",
				calls: 10,
				requests: 4,
				output_tokens: 200,
				generation_seconds: 4,
				p50_tps: 40,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "slow",
				provider: "minimax",
				calls: 3,
				requests: 3,
				output_tokens: 30,
				generation_seconds: 3,
				p50_tps: 9,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models.map((entry) => entry.model)).toEqual(["fast", "slow"]);
		// 时间点按时间升序，便于前端直接连线
		expect(report.models[0]!.points.map((point) => point.bucket)).toEqual(["2026-11-02T00:00:00.000Z", "2026-11-02T01:00:00.000Z"]);
		// 均值按生成秒数加权：(200 + 8000) / (4 + 80)；若按请求数平均会得到 (50*4 + 100*8) / 12 = 83.3，
		// 那条短窗口的 8 个请求会把整体拉低，与「这些 token 平均每秒生成多少」不符
		expect(report.models[0]!.avg_tps).toBeCloseTo(8200 / 84, 6);
		expect(report.models[0]!.requests).toBe(12);
		expect(report.models[0]!.calls).toBe(20);
	});

	it("同一模型由不同供应商执行时分成两条序列，速度不混算", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "claude-opus-4-5",
				provider: "opencode-go",
				calls: 8,
				requests: 8,
				output_tokens: 760,
				generation_seconds: 8,
				p50_tps: 90,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "claude-opus-4-5",
				provider: "claude-subscription",
				calls: 4,
				requests: 4,
				output_tokens: 160,
				generation_seconds: 4,
				p50_tps: 38,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models.map((entry) => [entry.model, entry.provider, entry.avg_tps])).toEqual([
			["claude-opus-4-5", "opencode-go", 95],
			["claude-opus-4-5", "claude-subscription", 40],
		]);
	});

	it("供应商为空的历史行仍可归组，provider 输出为空字符串", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "legacy-model",
				provider: null,
				calls: 3,
				requests: 3,
				output_tokens: 126,
				generation_seconds: 3,
				p50_tps: 41,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models[0]!.provider).toBe("");
		expect(report.models[0]!.avg_tps).toBeCloseTo(42, 6);
	});

	it("历史 cliproxy 行按模型前缀归一供应商，与真实 provider 合并成一条序列", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "cliproxy/commandcode/deepseek/deepseek-v4.1-flash",
				provider: "cliproxy",
				calls: 30,
				requests: 30,
				output_tokens: 2100,
				generation_seconds: 300,
				p50_tps: 68,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "cliproxy/commandcode/deepseek/deepseek-v4.1-flash",
				provider: "commandcode",
				calls: 20,
				requests: 20,
				output_tokens: 1800,
				generation_seconds: 20,
				p50_tps: 88,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		// 两行实际都由 CommandCode 执行：只应出现一张卡片，速度按生成秒数加权
		// （7 TPS × 300 秒 与 90 TPS × 20 秒 → 3900 / 320），而不是两条序列的算术平均
		expect(report.models).toHaveLength(1);
		const entry = report.models[0]!;
		expect(entry.provider).toBe("commandcode");
		expect(entry.calls).toBe(50);
		expect(entry.requests).toBe(50);
		expect(entry.avg_tps).toBeCloseTo(3900 / 320, 6);
	});

	it("cliproxy 前缀不是订阅供应商时归一为空供应商，仍可与空 provider 行合并", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "cliproxy/gpt-5.6-luna",
				provider: "cliproxy",
				calls: 5,
				requests: 5,
				output_tokens: 165,
				generation_seconds: 5,
				p50_tps: 32,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "cliproxy/gpt-5.6-luna",
				provider: "",
				calls: 3,
				requests: 3,
				output_tokens: 135,
				generation_seconds: 3,
				p50_tps: 44,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models).toHaveLength(1);
		expect(report.models[0]!.provider).toBe("");
		expect(report.models[0]!.calls).toBe(8);
	});

	it("排序看平均 TPS 而不是调用量：忙而慢的模型排在闲而快之后", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "busy-slow",
				provider: "minimax",
				calls: 1000,
				requests: 1000,
				output_tokens: 18000,
				generation_seconds: 1000,
				p50_tps: 18,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "quiet-fast",
				provider: "minimax",
				calls: 5,
				requests: 5,
				output_tokens: 900,
				generation_seconds: 5,
				p50_tps: 175,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models.map((entry) => entry.model)).toEqual(["quiet-fast", "busy-slow"]);
	});

	it("平均 TPS 相同时按样本量、再按名字稳定排序", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "b-model",
				provider: "minimax",
				calls: 4,
				requests: 4,
				output_tokens: 240,
				generation_seconds: 4,
				p50_tps: 60,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "a-model",
				provider: "minimax",
				calls: 4,
				requests: 4,
				output_tokens: 240,
				generation_seconds: 4,
				p50_tps: 60,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "heavy",
				provider: "minimax",
				calls: 40,
				requests: 40,
				output_tokens: 2400,
				generation_seconds: 40,
				p50_tps: 60,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models.map((entry) => entry.model)).toEqual(["heavy", "a-model", "b-model"]);
	});

	it("单个时段不足 3 个请求时不画点，也不计入模型级平均", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "steady",
				provider: "minimax",
				calls: 12,
				requests: 12,
				output_tokens: 1080,
				generation_seconds: 12,
				p50_tps: 85,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T01:00:00.000Z",
				model: "steady",
				provider: "minimax",
				calls: 1,
				requests: 1,
				output_tokens: 400,
				generation_seconds: 1,
				p50_tps: 400,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);
		const entry = report.models[0]!;

		// 单样本时段被当成「没有数据」：不出现，也不把 400 拉进平均
		expect(entry.points.map((point) => point.bucket)).toEqual(["2026-11-02T00:00:00.000Z"]);
		expect(entry.avg_tps).toBeCloseTo(90, 6);
		expect(entry.requests).toBe(12);
		// 调用量仍然完整计数
		expect(entry.calls).toBe(13);
	});

	it("两个请求的时段仍算样本不足，三个请求才成为数据点", () => {
		const row = (requests: number, p50: number): SpeedAggregateRow => ({
			bucket: "2026-11-02T00:00:00.000Z",
			model: "thin",
			provider: "minimax",
			calls: requests,
			requests,
			output_tokens: p50 * requests,
			generation_seconds: requests,
			p50_tps: p50,
			ttft_seconds: null,
			p50_ttft: null,
		});

		// 两个样本的中位数只是两者的平均，一侧异常就带偏曲线，所以还不画点
		const two = buildModelSpeedReport([row(2, 120)], OPTIONS);
		expect(two.models).toHaveLength(0);
		expect(two.models_without_speed).toEqual([{ model: "thin", provider: "minimax", calls: 2 }]);

		const three = buildModelSpeedReport([row(3, 120)], OPTIONS);
		expect(three.models).toHaveLength(1);
		expect(three.models[0]!.points).toHaveLength(1);
		expect(three.models[0]!.avg_tps).toBeCloseTo(120, 6);
	});

	it("同一批可测算请求的首字延迟按请求数加权，中位数不按生成秒数", () => {
		// 两桶样本量差别很大：若像 TPS 那样按生成秒数加权，20 秒生成窗口的那桶会
		// 独占读数，页面「平均等了多久才看到首字」就会失真。
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "steady",
				provider: "minimax",
				calls: 3,
				requests: 3,
				output_tokens: 240,
				generation_seconds: 2,
				p50_tps: 120,
				ttft_seconds: 4,
				p50_ttft: 1.8,
			},
			{
				bucket: "2026-11-02T01:00:00.000Z",
				model: "steady",
				provider: "minimax",
				calls: 10,
				requests: 10,
				output_tokens: 2000,
				generation_seconds: 20,
				p50_tps: 100,
				ttft_seconds: 30,
				p50_ttft: 3.2,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);
		const entry = report.models[0]!;

		expect(entry.points.map((point) => point.avg_ttft)).toEqual([4 / 3, 3]);
		expect(entry.points.map((point) => point.p50_ttft)).toEqual([1.8, 3.2]);
		// (4 + 30) / 13，而不是 (4 + 30) / 22（生成秒数）
		expect(entry.avg_ttft).toBeCloseTo(34 / 13, 6);
		// (1.8 × 3 + 3.2 × 10) / 13
		expect(entry.p50_ttft).toBeCloseTo((1.8 * 3 + 3.2 * 10) / 13, 6);
	});

	it("缺首字延迟的历史行保留 null，不把缺失当成 0 秒", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "legacy",
				provider: "minimax",
				calls: 4,
				requests: 4,
				output_tokens: 400,
				generation_seconds: 4,
				p50_tps: 100,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models[0]!.avg_ttft).toBeNull();
		expect(report.models[0]!.p50_ttft).toBeNull();
		expect(report.models[0]!.points[0]!.avg_ttft).toBeNull();
	});

	it("所有时段都样本不足时归入 without_speed，而不是画成空曲线", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "rare",
				provider: "minimax",
				calls: 1,
				requests: 1,
				output_tokens: 120,
				generation_seconds: 1,
				p50_tps: 120,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models).toHaveLength(0);
		expect(report.models_without_speed).toEqual([{ model: "rare", provider: "minimax", calls: 1 }]);
	});

	it("把没有可测算输出的模型单独列出，而不是丢弃或画成 0 TPS", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "text-model",
				provider: "minimax",
				calls: 5,
				requests: 4,
				output_tokens: 320,
				generation_seconds: 4,
				p50_tps: 75,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "image-model",
				provider: "minimax",
				calls: 12,
				requests: 0,
				output_tokens: null,
				generation_seconds: null,
				p50_tps: null,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "search-tool",
				provider: "minimax",
				calls: 7,
				requests: 0,
				output_tokens: null,
				generation_seconds: null,
				p50_tps: null,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models.map((entry) => entry.model)).toEqual(["text-model"]);
		expect(report.models_without_speed).toEqual([
			{ model: "image-model", provider: "minimax", calls: 12 },
			{ model: "search-tool", provider: "minimax", calls: 7 },
		]);
	});

	it("接受 PostgreSQL 的 timestamptz 文本（只带小时偏移），不把数据点丢成空序列", () => {
		// 驱动层对裸 SQL 投影可能返回文本而非 Date；生产环境观测到的形式是 "+00"
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-01 06:00:00+00",
				model: "MiniMax-M3",
				provider: "minimax",
				calls: 31,
				requests: 27,
				output_tokens: 2538,
				generation_seconds: 27,
				p50_tps: 79.1,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models_without_speed).toHaveLength(0);
		expect(report.models[0]!.points).toEqual([
			{ bucket: "2026-11-01T06:00:00.000Z", avg_tps: 94, p50_tps: 79.1, avg_ttft: null, p50_ttft: null, requests: 27 },
		]);
	});

	it("同时接受 ISO 与带分钟偏移的时间文本", () => {
		const rows: SpeedAggregateRow[] = [
			{
				bucket: "2026-11-01T01:00:00.000Z",
				model: "a",
				provider: "minimax",
				calls: 3,
				requests: 3,
				output_tokens: 33,
				generation_seconds: 3,
				p50_tps: 11,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-01 10:00:00+08:00",
				model: "a",
				provider: "minimax",
				calls: 3,
				requests: 3,
				output_tokens: 36,
				generation_seconds: 3,
				p50_tps: 12,
				ttft_seconds: null,
				p50_ttft: null,
			},
			{
				bucket: "2026-11-01 03:00:00.123",
				model: "a",
				provider: "minimax",
				calls: 3,
				requests: 3,
				output_tokens: 39,
				generation_seconds: 3,
				p50_tps: 13,
				ttft_seconds: null,
				p50_ttft: null,
			},
		];

		const report = buildModelSpeedReport(rows, OPTIONS);

		expect(report.models[0]!.points.map((point) => point.bucket)).toEqual([
			"2026-11-01T01:00:00.000Z",
			"2026-11-01T02:00:00.000Z",
			"2026-11-01T03:00:00.123Z",
		]);
	});

	it("回传口径信息与完整时间轴，页面据此在缺口处断线", () => {
		const report = buildModelSpeedReport([], OPTIONS);

		expect(report).toMatchObject({
			start_date: "2026-10-27",
			end_date: "2026-11-02",
			bucket: "hour",
			timezone: "Asia/Shanghai",
			min_output_tokens: 20,
			min_generation_window_ms: 300,
			min_bucket_requests: 3,
			buckets: OPTIONS.buckets,
		});
	});
});

describe("clipSpeedBuckets", () => {
	it("去掉还没发生的时段，保留当前所在的那一个桶", () => {
		const buckets = ["2026-11-02T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "2026-11-02T06:00:00.000Z"];
		// 05:35：06:00 的桶还没开始，不能出现在时间轴里；05:00 的桶还没走完，仍要保留
		expect(clipSpeedBuckets(buckets, new Date("2026-11-02T05:35:00.000Z"))).toEqual([
			"2026-11-02T04:00:00.000Z",
			"2026-11-02T05:00:00.000Z",
		]);
	});

	it("历史区间整段保留，落在整点上的现在也算当前桶已经开始", () => {
		const buckets = ["2026-11-02T04:00:00.000Z", "2026-11-02T05:00:00.000Z"];
		expect(clipSpeedBuckets(buckets, new Date("2026-11-03T00:00:00.000Z"))).toEqual(buckets);
		expect(clipSpeedBuckets(buckets, new Date("2026-11-02T05:00:00.000Z"))).toEqual(buckets);
	});
});

describe("speedProviderIdentity", () => {
	it("把 cliproxy 行归一成模型前缀里的订阅供应商", () => {
		expect(speedProviderIdentity("cliproxy/opencode-go/deepseek-v4", "cliproxy")).toBe("opencode-go");
		expect(speedProviderIdentity("CLIProxy/CommandCode/x", "CLIProxy")).toBe("commandcode");
		expect(speedProviderIdentity("opencode-go/deepseek-v4", "cliproxy")).toBe("opencode-go");
	});

	it("前缀不是订阅供应商时归一为空，与 Dashboard 的 modelSupplier 一致", () => {
		expect(speedProviderIdentity("cliproxy/gpt-5.6-luna", "cliproxy")).toBe("");
		expect(speedProviderIdentity("gpt-5.6-luna", "cliproxy")).toBe("");
	});

	it("非 cliproxy 行保留原值，只把空值与 - 归一为空", () => {
		expect(speedProviderIdentity("MiniMax-M3", "minimax")).toBe("minimax");
		expect(speedProviderIdentity("MiniMax-M3", " - ")).toBe("");
		expect(speedProviderIdentity("MiniMax-M3", null)).toBe("");
		expect(speedProviderIdentity("MiniMax-M3", undefined)).toBe("");
	});
});

describe("parseSpeedTimeZone", () => {
	it("未传时区时使用 UTC", () => {
		expect(parseSpeedTimeZone(undefined)).toBe("UTC");
		expect(parseSpeedTimeZone("   ")).toBe("UTC");
	});

	it("接受 IANA 时区名", () => {
		expect(parseSpeedTimeZone("Asia/Shanghai")).toBe("Asia/Shanghai");
		expect(parseSpeedTimeZone("America/New_York")).toBe("America/New_York");
	});

	it.each(["Mars/Phobos", "Asia Shanghai", "UTC; DROP TABLE", 42])("拒绝非法时区 %s", (value) => {
		expect(() => parseSpeedTimeZone(value)).toThrow(ApiError);
	});
});

describe("parseSpeedDateRange", () => {
	const now = new Date("2026-11-03T04:00:00Z");

	it("默认返回指定时区最近 7 个自然日", () => {
		expect(parseSpeedDateRange({}, "Asia/Shanghai", now)).toEqual({
			startDate: "2026-10-28",
			endDate: "2026-11-03",
			rangeDays: 6,
		});
	});

	it("按调用方时区判断今天，而不是按 UTC", () => {
		const lateUtc = new Date("2026-11-02T20:00:00Z");
		expect(currentDayInTimeZone("Asia/Shanghai", lateUtc)).toBe("2026-11-03");
		expect(currentDayInTimeZone("UTC", lateUtc)).toBe("2026-11-02");
	});

	it("接受显式区间", () => {
		expect(parseSpeedDateRange({ start_date: "2026-10-01", end_date: "2026-10-31" }, "UTC", now)).toEqual({
			startDate: "2026-10-01",
			endDate: "2026-10-31",
			rangeDays: 30,
		});
	});

	it.each([
		[{ start_date: "2026-11-05", end_date: "2026-11-03" }, "start_date must not be after end_date"],
		[{ start_date: "2026-02-30", end_date: "2026-03-05" }, "start_date must be a valid YYYY-MM-DD value"],
		[{ start_date: "2026/10/01", end_date: "2026-10-31" }, "start_date must be a valid YYYY-MM-DD value"],
		[{ start_date: "2025-01-01", end_date: "2026-11-03" }, "Date range must be at most 366 days"],
	])("拒绝非法区间 %#", (query, message) => {
		expect(() => parseSpeedDateRange(query as Record<string, unknown>, "UTC", now)).toThrow(message);
	});
});

describe("resolveSpeedBucket", () => {
	it("7 天以内默认按小时，更长区间默认按天", () => {
		expect(resolveSpeedBucket(6, undefined)).toBe("hour");
		expect(resolveSpeedBucket(7, undefined)).toBe("hour");
		expect(resolveSpeedBucket(29, undefined)).toBe("day");
	});

	it("允许显式指定粒度", () => {
		expect(resolveSpeedBucket(29, "hour")).toBe("hour");
		expect(resolveSpeedBucket(3, "day")).toBe("day");
	});

	it.each(["week", "HOUR", 7])("拒绝非法粒度 %s", (value) => {
		expect(() => resolveSpeedBucket(3, value)).toThrow(ApiError);
	});

	it("超过 31 天时拒绝小时桶", () => {
		expect(() => resolveSpeedBucket(90, "hour")).toThrow("hourly buckets are only available");
	});
});

describe("GET /global/model_speed", () => {
	it("从两组分位中单列 P1 和 P99，十等分边界仍包含原始极值和 P50", async () => {
		const { app } = createApp(ADMIN_AUTH, [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "fast",
				provider: "minimax",
				calls: 105,
				requests: 101,
				output_tokens: 8080,
				generation_seconds: 101,
				tps_quantiles: [2, 26, 30, 30, 40, 50, 55, 60, 75, 80, 100, 134, 450],
				ttft_seconds: 101,
				ttft_quantiles: [0.01, 0.12, 0.15, 0.3, 0.4, 0.5, 0.6, 0.7, 0.9, 1, 1.2, 1.8, 24],
			},
		]);

		const response = await request(app).get("/global/model_speed?start_date=2026-11-02&end_date=2026-11-02&bucket=hour");

		expect(response.status).toBe(200);
		expect(response.body.models[0].points[0]).toMatchObject({
			tps_quantiles: [2, 30, 30, 40, 50, 55, 60, 75, 80, 100, 450],
			p01_tps: 26,
			p50_tps: 55,
			p99_tps: 134,
			ttft_quantiles: [0.01, 0.15, 0.3, 0.4, 0.5, 0.6, 0.7, 0.9, 1, 1.2, 24],
			p01_ttft: 0.12,
			p50_ttft: 0.6,
			p99_ttft: 1.8,
		});
	});

	it("旧聚合行保留十分位值和中位数，不用极值推测 P1 和 P99", async () => {
		const tps = [20, 30, 30, 40, 50, 55, 60, 75, 80, 100, 450];
		const ttft = [0.1, 0.15, 0.3, 0.4, 0.5, 0.6, 0.7, 0.9, 1, 1.2, 4.5];
		const { app } = createApp(ADMIN_AUTH, [
			{
				bucket: "2026-11-02T00:00:00.000Z",
				model: "fast",
				provider: "minimax",
				calls: 14,
				requests: 11,
				output_tokens: 990,
				generation_seconds: 11,
				tps_quantiles: tps,
				ttft_seconds: 10.35,
				ttft_quantiles: ttft,
			},
		]);

		const response = await request(app).get("/global/model_speed?start_date=2026-11-02&end_date=2026-11-02&bucket=day");

		expect(response.status).toBe(200);
		expect(response.body.models[0]).toMatchObject({
			p50_tps: 55,
			p50_ttft: 0.6,
			points: [{ tps_quantiles: tps, ttft_quantiles: ttft, p50_tps: 55, p50_ttft: 0.6, avg_tps: 90, requests: 11 }],
		});
		for (const key of ["p01_tps", "p99_tps", "p01_ttft", "p99_ttft"]) {
			expect(response.body.models[0].points[0]).not.toHaveProperty(key);
		}
	});

	it("返回按模型分组的时间序列与完整时间轴", async () => {
		const { app } = createApp(
			ADMIN_AUTH,
			[
				{
					bucket: "2026-11-02T01:00:00.000Z",
					model: "MiniMax-M3",
					provider: "minimax",
					calls: 10,
					requests: 8,
					output_tokens: 800,
					generation_seconds: 8,
					p50_tps: 90,
					ttft_seconds: null,
					p50_ttft: null,
				},
			],
			[{ bucket_start: "2026-11-02T00:00:00.000Z" }, { bucket_start: "2026-11-02T01:00:00.000Z" }],
		);

		const response = await request(app).get("/global/model_speed?start_date=2026-11-01&end_date=2026-11-02&timezone=Asia/Shanghai");

		expect(response.status).toBe(200);
		expect(response.body.models).toHaveLength(1);
		expect(response.body.models[0]).toMatchObject({ model: "MiniMax-M3", provider: "minimax", requests: 8, calls: 10 });
		expect(response.body.models[0].points).toEqual([
			{ bucket: "2026-11-02T01:00:00.000Z", avg_tps: 100, p50_tps: 90, avg_ttft: null, p50_ttft: null, requests: 8 },
		]);
		expect(response.body.buckets).toEqual(["2026-11-02T00:00:00.000Z", "2026-11-02T01:00:00.000Z"]);
		expect(response.body.min_bucket_requests).toBe(3);
	});

	it("按实际上游请求模型归组，而不是请求别名或模型组", async () => {
		const { app, handle } = createApp(ADMIN_AUTH);

		await request(app).get("/global/model_speed?start_date=2026-11-01&end_date=2026-11-02");

		const query = handle.sqlText();
		// alias/fallback 后的 model 列仍可能是请求名；必须读上游请求体快照。
		expect(query).toContain("col:upstream_model");
		expect(query).toContain("proxy_server_request");
		expect(query).toContain("upstream_request");
		expect(query).toContain("body");
		expect(query).toContain("col:model");
		// 供应商是序列身份的一部分，响应必须带上实际执行的 Provider
		expect(query).toContain("col:custom_llm_provider");
	});

	it("只统计生成窗口至少占总耗时 1% 的调用，并用生成时长作分母", async () => {
		const { app, handle } = createApp(ADMIN_AUTH);

		await request(app).get("/global/model_speed?start_date=2026-11-01&end_date=2026-11-02");

		const query = handle.sqlText();
		expect(query).toContain("col:completionStartTime");
		expect(query).toContain("col:endTime");
		expect(query).toContain("0.01");
		// 首字延迟与 TPS 同门槛：同一批 eligible 请求的 completionStartTime - startTime
		expect(query).toContain("col:startTime");
		expect(query).toContain("ttft_quantiles");
	});

	it("internal_user 只查询自己产生的调用", async () => {
		const internalUser: UserAPIKeyAuth = { user_id: "user-42", user_role: "internal_user" } as UserAPIKeyAuth;
		const { app, handle } = createApp(internalUser);

		const response = await request(app).get("/global/model_speed?start_date=2026-11-01&end_date=2026-11-02");

		expect(response.status).toBe(200);
		expect(handle.sqlText()).toContain("user-42");
	});

	it("proxy_admin 不加 user 过滤", async () => {
		const { app, handle } = createApp(ADMIN_AUTH);

		const response = await request(app).get("/global/model_speed?start_date=2026-11-01&end_date=2026-11-02");

		expect(response.status).toBe(200);
		expect(handle.sqlText()).not.toContain("user-42");
	});

	it.each([
		["/global/model_speed?bucket=week", 400],
		["/global/model_speed?timezone=Mars/Phobos", 400],
		["/global/model_speed?start_date=2026-11-05&end_date=2026-11-03", 400],
	])("非法参数返回 400：%s", async (url, status) => {
		const { app } = createApp(ADMIN_AUTH);
		expect((await request(app).get(url)).status).toBe(status);
	});

	it("addDays 跨月边界正确", () => {
		expect(addDays("2026-10-31", 1)).toBe("2026-11-01");
		expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
		expect(addDays("2026-11-02", 1)).toBe("2026-11-03");
	});
});
