/**
 * 管理端点写请求是否需要清空进程内鉴权缓存。
 *
 * 鉴权缓存的失效本应由各仓储的写路径完成（`UserRepository`、`TeamRepository`、
 * `BudgetRepository` 都在写入后按主体或按 key 失效）。管理端点曾经用「任何非 GET 请求
 * 都清空全表」做兜底，问题是管理路由下还有大量与鉴权实体无关的写请求：Dashboard 的
 * `/spend/logs/ui/batch` 批量补详情、`/config/update` 改配置、`/update/ui_theme_settings`
 * 改主题。Dashboard 一路轮询这些接口，于是整个缓存每隔几秒就被清一次，5 分钟 TTL 在
 * 生产上等于不存在，每个推理请求都要重新做一遍 token → 用户 → 终端用户 → 团队 → 预算的
 * 串行查询，正好压在首个上游请求之前。
 *
 * 现在只有真正会改动鉴权实体的面才兜底清空；其余写请求交给仓储自己的失效逻辑。
 */

/** 写入后可能改动鉴权实体的路径前缀。 */
const AUTH_ENTITY_PATH_PREFIXES = [
	"/key/",
	"/user/",
	"/internal/user/",
	"/team/",
	"/organization/",
	"/customer/",
	"/budget/",
	"/credential/",
	"/end_user/",
	"/v2/key/",
	"/v2/team/",
	"/v2/user/",
] as const;

/**
 * 判断一次管理端点写请求之后是否要清空鉴权缓存。
 * @param method - HTTP 方法
 * @param path - 请求路径（不含查询串）
 */
export function shouldInvalidateAuthCacheForWrite(method: string, path: string): boolean {
	if (method === "GET" || method === "HEAD") {
		return false;
	}
	const normalized = path.toLowerCase();
	return AUTH_ENTITY_PATH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}
