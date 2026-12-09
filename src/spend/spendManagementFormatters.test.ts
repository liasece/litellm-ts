import { normalizeSpendLogRow, toIsoTimestamp } from "./spendManagementFormatters";

describe("toIsoTimestamp", () => {
	test("把 pg 无时区文本按 UTC 解释为 ISO 字符串", () => {
		// UNION 合并路径下 completionStartTime / endTime 由裸 SQL 列透出，
		// node-postgres 返回 "YYYY-MM-DD HH:MM:SS.mmm"，不带时区。
		expect(toIsoTimestamp("2026-10-29 15:21:58.873")).toBe("2026-10-29T15:21:58.873Z");
	});

	test("保留 pg 文本里的偏移量", () => {
		expect(toIsoTimestamp("2026-10-29 15:22:04.876+00")).toBe("2026-10-29T15:22:04.876Z");
		expect(toIsoTimestamp("2026-10-29 23:22:04.876+08")).toBe("2026-10-29T15:22:04.876Z");
	});

	test("Date 与已带时区的 ISO 字符串幂等", () => {
		const date = new Date("2026-10-29T15:21:58.873Z");
		expect(toIsoTimestamp(date)).toBe("2026-10-29T15:21:58.873Z");
		expect(toIsoTimestamp("2026-10-29T15:21:58.873Z")).toBe("2026-10-29T15:21:58.873Z");
	});

	test("null / 空值 / 无法识别的输入原样返回", () => {
		expect(toIsoTimestamp(null)).toBeNull();
		expect(toIsoTimestamp(undefined)).toBeUndefined();
		expect(toIsoTimestamp("not-a-date")).toBe("not-a-date");
		expect(toIsoTimestamp(0)).toBe(0);
	});
});

describe("normalizeSpendLogRow", () => {
	test("混合时间格式统一成可被浏览器正确解析的 ISO UTC", () => {
		// 复现生产 UNION 响应：startTime 是 Date，completionStartTime 是无时区文本。
		const row = normalizeSpendLogRow({
			request_id: "req-1",
			startTime: new Date("2026-10-29T15:21:56.342Z"),
			endTime: "2026-10-29 15:22:04.876+00",
			completionStartTime: "2026-10-29 15:21:58.873",
		});

		expect(row.startTime).toBe("2026-10-29T15:21:56.342Z");
		expect(row.completionStartTime).toBe("2026-10-29T15:21:58.873Z");
		expect(row.endTime).toBe("2026-10-29T15:22:04.876Z");

		// 浏览器据此计算 TTFT 必须为正，且与数据库中的 2531ms 一致。
		const ttftMs = new Date(row.completionStartTime as string).getTime() - new Date(row.startTime as string).getTime();
		expect(ttftMs).toBe(2531);
	});
});

describe("legacy failed fallback attribution", () => {
	const failedRow = {
		status: "failure",
		model: "qwen3.8-27b",
		model_group: "qwen3.8-27b",
		model_id: null,
		proxy_server_request: { upstream_request: { body: { model: "MiniMax-M3.1-Flash" } } },
	};

	test("uses the persisted actual upstream model and preserves the requested group", () => {
		expect(normalizeSpendLogRow(failedRow)).toMatchObject({ model: "MiniMax-M3.1-Flash", model_group: "qwen3.8-27b" });
	});

	test.each([
		{ status: "success" },
		{ model_id: "existing-deployment" },
		{ proxy_server_request: {} },
		{ proxy_server_request: { upstream_request: { body: { model: "" } } } },
	])("preserves recorded attribution when recovery lacks evidence or is unnecessary: %j", (overrides) => {
		expect(normalizeSpendLogRow({ ...failedRow, ...overrides }).model).toBe("qwen3.8-27b");
	});

	test("does not substitute an unexecuted fallback target for the actual upstream", () => {
		expect(normalizeSpendLogRow({ ...failedRow, metadata: { resolved_model_group: "unavailable-final-group" } }).model).toBe(
			"MiniMax-M3.1-Flash",
		);
	});
});

describe("historical client abort status", () => {
	const row = {
		request_id: "legacy-client-abort",
		status: "failure",
		spend: 1.25,
		total_tokens: 5,
		metadata: {
			status: "failure",
			error_information: { error_type: "AbortError", error_message: "client aborted" },
		},
	};

	test("keeps cancellation status, diagnostics and observed billing consistent", () => {
		expect(normalizeSpendLogRow(row)).toMatchObject({
			status: "aborted",
			spend: 1.25,
			total_tokens: 5,
			metadata: { status: "aborted", error_information: row.metadata.error_information },
		});
		expect(normalizeSpendLogRow({ ...row, status: "aborted" }).metadata).toMatchObject({ status: "aborted" });
		expect(row.metadata.status).toBe("failure");
	});

	test.each([
		"客户端在响应完成前断开连接（/v1/messages）",
		"上游请求已取消：客户端在响应完成前断开连接（/v1/messages）（https://provider.example/v1/messages）",
	])("treats the Anthropic/Chat disconnect reason as aborted: %s", (message) => {
		const anthropicRow = {
			...row,
			metadata: { status: "failure", error_information: { error_type: "AbortError", error_message: message } },
		};
		expect(normalizeSpendLogRow(anthropicRow)).toMatchObject({
			status: "aborted",
			metadata: { status: "aborted", error_information: anthropicRow.metadata.error_information },
		});
	});

	test.each([
		{ error_type: "AbortError", error_message: "provider timeout" },
		{ error_type: "AbortError", error_message: "This operation was aborted" },
		{ error_type: "Error", error_message: "client aborted" },
	])("keeps upstream and unclassified errors as failures: %j", (error) => {
		expect(normalizeSpendLogRow({ ...row, metadata: { status: "failure", error_information: error } })).toMatchObject({
			status: "failure",
			metadata: { status: "failure" },
		});
	});

	test("preserves explicit failure and success outcomes instead of applying legacy recovery", () => {
		expect(normalizeSpendLogRow({ ...row, metadata: { ...row.metadata, termination_reason: "request_failed" } })).toMatchObject({
			status: "failure",
			metadata: { status: "failure" },
		});
		expect(normalizeSpendLogRow({ ...row, status: "success", metadata: { ...row.metadata, status: "success" } })).toMatchObject({
			status: "success",
			metadata: { status: "success" },
		});
	});
});
