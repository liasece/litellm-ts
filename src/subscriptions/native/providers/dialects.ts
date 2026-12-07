/**
 * 订阅供应商的方言声明。
 *
 * 每个适配器的 `route()` 都从这里拿方言值，名字固定成 `<source>.<base>`。这样同一家
 * 供应商的多种路由（例如 OpenCode 按模型分别走 chat、messages、responses）在日志里
 * 天然可分辨，新增一家供应商也不用再想命名规则。
 *
 * 方言只描述「线上说的是哪种官方协议」，不代表它有自己的反向转换：请求方向的特化
 * 留在适配器的计划构造里，响应方向的拆信封与修补作为方言的钩子一起声明，方向单一，
 * 不进入 `pairs` 矩阵。
 */

import { wireDialect } from "../../../protocol/dialect";
import type { WireProtocol } from "../../../protocol/types";
import type { SubscriptionDialect, SubscriptionSource } from "../types";

/**
 * 方言里除名字与 base 以外的部分：响应方向的拆信封与修补。
 *
 * 四个钩子都可缺省，缺省即「上游报文就是官方协议的样子」。
 */
export type SubscriptionDialectHooks = Omit<SubscriptionDialect, "name" | "base">;

/**
 * 按供应商、协议与其响应钩子构造方言。
 * @param source - 订阅账号来源
 * @param base - 线上实际使用的官方协议
 * @param hooks - 响应方向的拆信封与修补
 * @returns 方言值，名字为 `<source>.<base>`
 */
export function providerDialect(source: SubscriptionSource, base: WireProtocol, hooks: SubscriptionDialectHooks = {}): SubscriptionDialect {
	return { ...wireDialect(`${source}.${base}`, base), ...hooks };
}
