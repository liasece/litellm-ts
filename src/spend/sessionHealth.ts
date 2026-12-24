/** 会话健康度是复核线索，同一会话可同时满足多种判据。 */
export const SESSION_HEALTH_CODES = ["split", "merge", "unlinked", "compression", "consumption"] as const;

/** 列表筛选与详情证据共用的类别。 */
export type SessionHealth = (typeof SESSION_HEALTH_CODES)[number];

/** PostgreSQL 的 COUNT 可能以文本返回，缺少可见证据的类别不告警。 */
export type SessionHealthFacts = Partial<Record<`${SessionHealth}_count`, number | string | null>>;

/**
 * 只根据已裁剪到可见范围内的证据计数分类，不能用全局分支数替代。
 * @param facts - 每类信号的可见请求数
 */
export function sessionHealth(facts: SessionHealthFacts): SessionHealth[] {
	return SESSION_HEALTH_CODES.filter((code) => Number(facts[`${code}_count`]) > 0);
}
