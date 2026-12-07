/**
 * 订阅供应商的方言声明。
 *
 * 每个适配器的 `route()` 都从这里拿方言值，名字固定成 `<source>.<base>`。这样同一家
 * 供应商的多种路由（例如 OpenCode 按模型分别走 chat、messages、responses）在日志里
 * 天然可分辨，新增一家供应商也不用再想命名规则。
 *
 * 方言只描述「线上说的是哪种官方协议」，不代表它有自己的反向转换：供应商特化仍然
 * 留在适配器的 `build()` 与响应钩子里，方向单一，不进入 `pairs` 矩阵。
 */

import { type WireDialect, wireDialect } from "../../../protocol/dialect";
import type { WireProtocol } from "../../../protocol/types";
import type { SubscriptionSource } from "../types";

/**
 * 按供应商与协议构造方言。
 * @param source - 订阅账号来源
 * @param base - 线上实际使用的官方协议
 * @returns 方言值，名字为 `<source>.<base>`
 */
export function providerDialect(source: SubscriptionSource, base: WireProtocol): WireDialect {
	return wireDialect(`${source}.${base}`, base);
}
