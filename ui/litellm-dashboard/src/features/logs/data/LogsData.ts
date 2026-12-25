import { requestJson } from "../../gateway/data/Requests";
import type { SessionGroupRef, SessionLogsOptions } from "../support/LogsModels";
import { parseActiveLogs, parseLogDetail, parseLogDetailsBatch, parseLogsPage, parseSessionLogsPage } from "../api/LogsSchemas";

export const logsApi = {
	list: (params: URLSearchParams, signal?: AbortSignal) => requestJson("/spend/logs/ui?" + params.toString(), { signal }, parseLogsPage),
	// 当前仍在处理的请求快照；账号卡片用它把在途请求挂到各自账号下（行里带 upstream_account）。
	active: (signal?: AbortSignal) => requestJson("/spend/logs/ui/active", { signal }, parseActiveLogs),
	// compact=true 让服务端只下发一份顶层 messages，其他副本留 "$messages" 标记；
	// 前端在展示层还原（见 LogDetailsDisplayLogic.resolveCompactAliases）。
	// start_date 可省略：开区间起点没有真实下界，不能拿前端兜底时间伪造一个。
	detail: (requestId: string, startDate?: string, signal?: AbortSignal) => {
		const params = new URLSearchParams({ compact: "true" });
		if (startDate) params.set("start_date", startDate);
		return requestJson("/spend/logs/ui/" + encodeURIComponent(requestId) + "?" + params.toString(), { signal }, parseLogDetail);
	},
	// 已结算详情不可变，前端缓存缺失的 request_id 时用批量接口一次补齐，避免逐条打开再请求。
	detailsBatch: (requests: readonly { request_id: string; start_date?: string; end_date?: string }[], signal?: AbortSignal) =>
		requestJson("/spend/logs/ui/batch", { method: "POST", body: JSON.stringify({ requests }), signal }, parseLogDetailsBatch),
	session: (group: SessionGroupRef, options: SessionLogsOptions = {}) => {
		const params = new URLSearchParams({ session_group_type: group.type, session_group_id: group.id });
		if (options.page !== undefined) params.set("page", String(options.page));
		if (options.pageSize !== undefined) params.set("page_size", String(options.pageSize));
		if (options.teamId) params.set("team_id", options.teamId);
		if (options.snapshot) params.set("snapshot", options.snapshot);
		if (options.cursor) params.set("cursor", options.cursor);
		if (options.knownTotal !== undefined) params.set("known_total", String(options.knownTotal));
		if (options.includeContent) params.set("include_content", "true");
		return requestJson(
			"/spend/logs/session/ui?" + params.toString().replace(/\+/g, "%20"),
			{ signal: options.signal },
			parseSessionLogsPage,
		);
	},
};
export type LogsApi = typeof logsApi;

/**
 * End User 表头过滤器的候选上限。
 *
 * 端用户表可能有数万行，全量下发（实测 22 MB）会让每次输入都重下一整份列表；
 * 这里与 Model / Key Alias 选择器一样只要一页候选。
 */
const END_USER_CHOICE_LIMIT = 50;

/**
 * 构造 End User 候选查询；`search` 由服务端按 user_id 做大小写不敏感包含匹配。
 * @param term - 用户在筛选面板里输入的搜索词
 */
function endUserChoicesQuery(term: string): string {
	const params = new URLSearchParams({ size: String(END_USER_CHOICE_LIMIT) });
	const query = term.trim();
	if (query) params.set("search", query);
	return "/customer/list?" + params.toString();
}

export function loadEndUsers(term: string, signal: AbortSignal) {
	return requestJson(endUserChoicesQuery(term), { signal });
}
