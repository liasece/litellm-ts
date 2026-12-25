/**
 * 列表的失效版本只在写入成功后推进。它不是持久化序列号，连接重建仍须重读当前列表。
 * 写入方无需认识 WebSocket 连接，也不会同步执行任何不可控的回调。
 */
let revision = 0;

/** 多次写入可以合并成一次刷新。 */
export function markSpendLogChanged(): void {
	revision++;
}

/** 供日志列表传输端判断自上次刷新以来是否有变化。 */
export function spendLogRevision(): number {
	return revision;
}
