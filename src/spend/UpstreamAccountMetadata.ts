/**
 * 上游账号展示身份的读侧实现。
 *
 * Usage 的账号维度与日志详情都要把「实际使用的上游 key」翻译成可读账号。两处若各写一套
 * label 规则，同一个账号会随着 Provider、Key 型账号或回收状态在不同页面显示成不同名字，
 * 因此这里集中承担两件事：
 *   - 按 `LiteLLM_UpstreamKeyAccount` 的 `(kind, id)` 读取订阅账号 / Credential 的窄字段；
 *   - 用与 Usage 相同的优先级生成展示名（邮箱 → 手工 label → 旧 auth 文件名 → 账号 ID）。
 *
 * 只读取 email / label / account_key / provider：订阅账号 payload 里有 token，
 * 不能因为要展示一个名字就把整段 payload 读进详情响应。
 */

import type { DrizzleDb } from "../core/db/Database";
import { createModuleLogger } from "../core/utils/logger";
import { credentialRepositoryFor } from "../repositories/CredentialRepository";
import { spendReportingRepositoryFor } from "../repositories/SpendReportingRepository";
import { webUiSupportRepositoryFor } from "../repositories/WebUiSupportRepository";
import { subscriptionAccountDisplayName } from "../subscriptions/accountEmail";

const logger = createModuleLogger("Spend:UpstreamAccount");

/** 上游账号种类，与 `LiteLLM_UpstreamKeyAccount.account_kind` 对齐。 */
export type UpstreamAccountKind = "subscription" | "credential";

/** 一次账号身份读取的输入。 */
export interface UpstreamAccountIdentityRef {
	/** 账号种类；决定 id 指向订阅账号表还是 Credential 表。 */
	readonly kind: UpstreamAccountKind;
	/** 订阅账号 ID 或不可变的 Credential 名。 */
	readonly id: string;
	/** 账号表查不到时用于展示的 provider（关联表或日志行观测值）。 */
	readonly providerFallback?: string | null;
}

/** 可直接展示的上游账号身份；不含任何密钥或完整账号 payload。 */
export interface UpstreamAccountIdentity {
	/** 账号种类；决定 id 指向哪张账号表。 */
	readonly kind: UpstreamAccountKind;
	/** 订阅账号 ID 或不可变的 Credential 名。 */
	readonly id: string;
	/** 展示名：订阅账号带 Provider 前缀，Credential 为名称本身。 */
	readonly label: string;
	/** 账号所属 Provider；订阅账号取账号表的 source，Credential 取凭据或关联表 provider。 */
	readonly provider: string;
	/** 订阅账号已进入回收站。 */
	readonly trashed: boolean;
	/** 账号表里已不存在；查询失败时保持 false，避免把「查不到」误报成「已删除」。 */
	readonly deleted: boolean;
}

/** 批量身份读取结果；`identities` 的键由 {@link upstreamAccountIdentityKey} 生成。 */
export interface UpstreamAccountIdentityLookup {
	/** 已解析的账号身份；键为 `${kind}:${id}`。 */
	readonly identities: ReadonlyMap<string, UpstreamAccountIdentity>;
	/** 账号 / Credential 表读取失败；调用方不应把缺失当成已删除。 */
	readonly lookupFailed: boolean;
}

/**
 * 账号身份在 Map 里的稳定键；Usage 的分组键也用同一格式。
 * @param kind - 账号种类
 * @param id - 账号 ID 或 Credential 名
 */
export function upstreamAccountIdentityKey(kind: UpstreamAccountKind, id: string): string {
	return kind + ":" + id;
}

/**
 * 把关联表里的自由文本 kind 收敛为受支持的账号种类。
 * @param value - `LiteLLM_UpstreamKeyAccount.account_kind`
 */
export function parseUpstreamAccountKind(value: unknown): UpstreamAccountKind | null {
	return value === "subscription" || value === "credential" ? value : null;
}

/**
 * 批量读取上游账号的展示身份。
 *
 * 订阅账号与 Credential 各发一次 IN 查询，单次调用最多两次往返；任何一次查询失败都
 * 降级为「用 ID 与 provider 兜底」，调用方仍能展示可辨识的行，只是无法判断是否已删除。
 * @param db - 数据库实例
 * @param refs - 账号引用；重复引用只查一次
 */
export async function loadUpstreamAccountIdentities(
	db: DrizzleDb,
	refs: readonly UpstreamAccountIdentityRef[],
): Promise<UpstreamAccountIdentityLookup> {
	const subscriptionIds = new Set<string>();
	const credentialNames = new Set<string>();
	for (const ref of refs) {
		if (ref.kind === "subscription") {
			subscriptionIds.add(ref.id);
		} else {
			credentialNames.add(ref.id);
		}
	}

	const subscriptions = new Map<
		string,
		{
			readonly email: string | null;
			readonly displayName: string | null;
			readonly label: string | null;
			readonly accountKey: string;
			readonly provider: string;
			readonly trashed: boolean;
		}
	>();
	const credentials = new Map<string, { readonly provider: string | null }>();
	let lookupFailed = false;
	try {
		if (subscriptionIds.size > 0) {
			const rows = await webUiSupportRepositoryFor(db).listSubscriptionAccountMetadata([...subscriptionIds]);
			for (const row of rows) {
				subscriptions.set(row.id, {
					email: row.email,
					displayName: row.displayName,
					label: row.label,
					accountKey: row.accountKey,
					provider: row.provider,
					trashed: row.trashedAt !== null,
				});
			}
		}
		if (credentialNames.size > 0) {
			const rows = await credentialRepositoryFor(db).listIdentityMetadata([...credentialNames]);
			for (const row of rows) {
				credentials.set(row.name, { provider: row.provider });
			}
		}
	} catch (error) {
		// 账号维度与日志详情都不应因为一张辅助表读失败而整体不可用；键与花费仍然可信。
		lookupFailed = true;
		logger.warn("上游账号元数据查询失败，使用 ID 降级", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

	const identities = new Map<string, UpstreamAccountIdentity>();
	for (const ref of refs) {
		const key = upstreamAccountIdentityKey(ref.kind, ref.id);
		if (identities.has(key)) {
			continue;
		}
		const fallbackProvider = ref.providerFallback ?? "";
		if (ref.kind === "subscription") {
			const account = subscriptions.get(ref.id);
			const provider = account?.provider ?? fallbackProvider;
			identities.set(key, {
				kind: "subscription",
				id: ref.id,
				label: subscriptionAccountDisplayName({
					displayName: account?.displayName,
					email: account?.email,
					label: account?.label,
					accountKey: account?.accountKey,
					provider: provider,
					id: ref.id,
				}),
				provider: provider,
				trashed: account?.trashed ?? false,
				deleted: account === undefined && !lookupFailed,
			});
		} else {
			const credential = credentials.get(ref.id);
			identities.set(key, {
				kind: "credential",
				id: ref.id,
				label: ref.id,
				provider: credential?.provider ?? fallbackProvider,
				trashed: false,
				deleted: credential === undefined && !lookupFailed,
			});
		}
	}
	return { identities: identities, lookupFailed: lookupFailed };
}

/**
 * 按 request_id 解析最终实际使用的上游账号（日志详情用）。
 *
 * 归因来自已结算 SpendLogs 行的 key 指纹与 `LiteLLM_UpstreamKeyAccount` 关联；在途请求
 * 不走这条路径，它由 `LiteLLM_ActiveRequests` 自己的上游账号三列直接表达（记录上游交换
 * 时写入，见 `/spend/logs/ui/active`）。命中不到就返回空映射，表示「现在还没有可展示的
 * 账号」，调用方不要把它当成失败；在途行没有账号事实时同样如此。任一查询异常都降级为
 * 附加信息缺失，详情正文仍照常返回。
 * @param db - 数据库实例
 * @param requestIds - 需要归因的请求 ID
 * @returns 命中的 request_id → 账号身份
 */
export async function resolveFinalUpstreamAccounts(
	db: DrizzleDb,
	requestIds: readonly string[],
): Promise<Map<string, UpstreamAccountIdentity>> {
	const unique = [...new Set(requestIds.filter((requestId) => requestId.length > 0))];
	if (unique.length === 0) {
		return new Map();
	}
	try {
		const refs = await spendReportingRepositoryFor(db).listUpstreamAccountRefs(unique);
		const lookup = await loadUpstreamAccountIdentities(
			db,
			refs.flatMap((ref) => {
				const kind = parseUpstreamAccountKind(ref.account_kind);
				return kind === null ? [] : [{ kind: kind, id: ref.account_id, providerFallback: ref.provider }];
			}),
		);
		const result = new Map<string, UpstreamAccountIdentity>();
		for (const ref of refs) {
			const kind = parseUpstreamAccountKind(ref.account_kind);
			if (kind === null) {
				continue;
			}
			const identity = lookup.identities.get(upstreamAccountIdentityKey(kind, ref.account_id));
			if (identity !== undefined) {
				result.set(ref.request_id, identity);
			}
		}
		return result;
	} catch (error) {
		logger.warn("日志详情上游账号解析失败，跳过账号展示", {
			error: error instanceof Error ? error.message : String(error),
		});
		return new Map();
	}
}
