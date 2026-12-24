import { it, expect, vi, afterEach } from "vitest";
import { fetchSessions } from "./SessionsApi";
afterEach(() => vi.unstubAllGlobals());
it("仅读取会话列表的汇总投影，保留空标题和游标，丢弃未声明的正文", async () => {
	const row = {
		session_group_type: "session_id",
		session_group_id: "id",
		title: null,
		clients: ["Codex"],
		models: ["gpt"],
		request_count: 7,
		branch_count: 2,
		compression_count: 1,
		total_tokens: 432,
		spend: 0.09,
		first_seen: "2026-01-01T00:00:00Z",
		last_seen: "2026-01-01T00:01:00Z",
		active_count: 1,
		health: ["split"],
		legacy: false,
		last_request_id: "last",
	};
	const request = vi
		.fn()
		.mockResolvedValue(Response.json({ data: [{ ...row, messages: ["ignored"] }], indexing: true, next_cursor: "more" }));
	vi.stubGlobal("fetch", request);
	const { signal } = new AbortController();
	const result = await fetchSessions("limit=30&client=Codex", signal);
	expect(request).toHaveBeenCalledWith(
		"/spend/logs/sessions?limit=30&client=Codex",
		expect.objectContaining({ signal, credentials: "include" }),
	);
	expect(result).toEqual({ data: [row], indexing: true, next_cursor: "more" });
});
