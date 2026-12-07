/**
 * 上游账号身份的形状，作为叶子类型存在。
 *
 * 这个接口同时出现在两侧：写入方是 `router/UpstreamKeyIdentity`（Router 在选定
 * deployment、拿到真正发往上游的 key 后挂上身份），读取方是 `db/schema` 的列类型、
 * `types/spend` 的日志行与 `types/upstreamLog` 的上游诊断上下文。谁定义它都会让另一方
 * 反向依赖：定义在 router 里，schema 和 types 就得 import 路由层；定义在 types 里，
 * router 又得 import 回来。
 *
 * 所以形状放在最底层、不认识任何一方的叶子文件里，三方都只依赖它。
 */

/** 订阅账号或 LLM Credential。 */
export type UpstreamAccountKind = "subscription" | "credential";

/** 实际使用了一个上游 key 的账号身份。 */
export interface UpstreamAccountRef {
	/** 账号种类；决定 account_id 指向订阅账号表还是 Credential 表。 */
	readonly kind: UpstreamAccountKind;
	/** 订阅账号 ID 或不可变的 Credential 名。 */
	readonly id: string;
	/** 上游来源（订阅 source）或部署 provider。 */
	readonly provider: string;
}
