import { getServerRootPath } from "../../platform/support/ApiEnvironmentSupport";
import type { LogEntry } from "../support/LogsModels";

/** 一次上一条 / 下一条切换的判定结果。 */
export interface LogStepPlan {
	/** 目标行；`null` 表示要换页，由调用方取新页的首行或末行。 */
	row: LogEntry | null;
	/** 换页时要去的页码；同页内切换或已到边缘时为 `null`。 */
	page: number | null;
	/** 已经在结果集边缘，切换无效。 */
	blocked: boolean;
}
/**
 * 当前详情在本次筛选结果中的序号。
 *
 * 服务端分页只下发当前页，序号必须把已过的页数算进去；只看页内下标会让第二页的
 * 第一条显示成「1 / 总数」，读者对照 J/K 时会误以为又回到了结果开头。
 * 深链接打开的行不在当前页时返回 null，由视图隐藏序号而不是猜一个位置。
 * @param rows - 当前页的筛选结果
 * @param requestId - 详情当前打开的请求
 * @param currentPage - 当前页码，从 1 开始
 * @param pageSize - 每页条数
 * @param total - 服务端给出的筛选结果总数
 */
export function filteredLogPosition(
	rows: readonly LogEntry[],
	requestId: string,
	currentPage: number,
	pageSize: number,
	total: number,
): { index: number; total: number } | null {
	if (!requestId) return null;
	const index = rows.findIndex((row) => row.request_id === requestId);
	if (index < 0) return null;
	return { index: (Math.max(1, currentPage) - 1) * pageSize + index + 1, total };
}
/**
 * 决定上一条 / 下一条落在当前页内还是要换页。
 *
 * 详情抽屉的 J/K 原来按「会话事件，然后当前页列表」找相邻行，会话接口只按 session_group
 * 查询、不带列表筛选，所以筛选出某个模型后按 J 会跳到同会话里不符合筛选的请求。现在序列
 * 只有当前筛选条件下的一页，筛选就是导航的边界；走到页边缘时换到相邻页，否则 J/K 在第 100
 * 条之后会突然没反应，读者会以为筛选把后面的行吃掉了。
 *
 * 判定放在这里而不是 store 里，是因为「边缘要不要换页」是纯决策，可以脱离 Vue 响应式和
 * 网络直接验证；store 只负责执行换页并把选中态写回。
 * @param rows - 当前筛选条件下的当前页行，按列表排序
 * @param currentId - 当前打开的 request_id；不在这一页时按页序取边缘
 * @param offset - 1 取下一条，-1 取上一条
 * @param currentPage - 当前页码
 * @param totalPages - 服务端给出的总页数；筛选后的总数只有服务端知道
 */
export function planLogStep(
	rows: readonly LogEntry[],
	currentId: string,
	offset: number,
	currentPage: number,
	totalPages: number,
): LogStepPlan {
	if (!currentId) return { row: null, page: null, blocked: true };
	const index = rows.findIndex((row) => row.request_id === currentId);
	if (index >= 0) {
		const row = rows[index + offset];
		// 同页内有相邻行就地切换，不惊动分页。
		if (row) return { row, page: null, blocked: false };
	}
	const page = currentPage + offset;
	// 越界判断用服务端的总页数：本地无法从当前页推断筛选后的总数。
	if (page < 1 || page > totalPages) return { row: null, page: null, blocked: true };
	return { row: null, page, blocked: false };
}

/**
 * 日志详情的深链：`?page=logs&log=<request_id>`。
 *
 * Logs 页从 URL 的 `log` 参数恢复详情抽屉（见 LogsUrlLogic / LogsPageComponent），所以
 * 任何页面都能用一条链接把用户带到某次请求。日志页只有 legacy `?page=` 形式、没有独立
 * 路径，这里按 uiBase 拼装，避免依赖路由命名。
 * @param requestId - 要打开的请求 ID
 * @param uiBase - dashboard 根路径，默认 `/ui`
 */
export function requestLogHref(requestId: string, uiBase = "/ui"): string {
	const base = uiBase.replace(/\/+$/, "");
	return base + "/?" + new URLSearchParams({ page: "logs", log: requestId }).toString();
}

/**
 * 当前 dashboard 的 uiBase；页面直接用它拼 legacy 路由链接。
 */
export function currentUiBase(): string {
	const root = getServerRootPath().replace(/\/+$/, "");
	return (root === "/" ? "" : root) + "/ui";
}
