import { querySubscriptionAccounts, querySubscriptionQuota, updateSubscriptionAccount } from "../../cliproxy/data/CliProxyData";
import { z } from "zod";
import { requestJson } from "../../gateway/data/Requests";
/* 缓存与接口共用同一份 schema：本地快照解析失败就整条丢弃，不会把半截数据画到页面上。 */
export const quotaWindowSchema = z.object({
	id: z.string(),
	label: z.string(),
	remaining_percent: z.number().nullable(),
	resets_at: z.string().nullable(),
});
const balance = z.object({ label: z.string(), used: z.number(), limit: z.number(), unit: z.string() });
const subscriptionStateSchema = z.enum(["active", "canceling", "canceled"]);
export const upstreamAccountSchema = z
	.object({
		auth_index: z.string(),
		key: z.string(),
		provider: z.string(),
		email: z.string().nullable(),
		/** 调度权重；null 表示未设置，后端按默认权重调度。 */
		weight: z.number().nullable(),
		subscription_state: subscriptionStateSchema.nullable().optional(),
	})
	.passthrough();
export const accountQuotaSchema = z
	.object({
		provider: z.string(),
		plan: z.string().nullable(),
		subscription_expires_at: z.string().nullable(),
		windows: z.array(quotaWindowSchema),
		balances: z.array(balance),
		email: z.string().nullable().optional(),
		subscription_state: subscriptionStateSchema.optional(),
		fetched_at: z.string(),
	})
	.passthrough();
export const builtInQuotaAccountSchema = z
	.object({
		id: z.string(),
		provider: z.string(),
		label: z.string(),
		models: z.array(z.string()),
		account_kind: z.enum(["subscription", "pay_as_you_go", "unknown"]),
		plan: z.string().nullable(),
		subscription_expires_at: z.string().nullable(),
		windows: z.array(quotaWindowSchema),
		balances: z.array(
			z.object({ label: z.string(), remaining: z.number(), unit: z.string(), details: z.array(z.string()).optional() }),
		),
		warning: z.string().optional(),
		fetched_at: z.string(),
		error: z.string().optional(),
	})
	.passthrough();
export type UpstreamAccount = z.infer<typeof upstreamAccountSchema>;
export type AccountQuota = z.infer<typeof accountQuotaSchema>;
export type BuiltInQuotaAccount = z.infer<typeof builtInQuotaAccountSchema>;
export type QuotaWindow = z.infer<typeof quotaWindowSchema>;
export const upstreamQuotaApi = {
	accounts: (signal?: AbortSignal) =>
		querySubscriptionAccounts(false, signal).then((v) => z.object({ data: z.array(upstreamAccountSchema) }).parse(v).data),
	/** 缺省读取服务端落库的存量快照；refresh 才穿透上游取真实数字。 */
	quota: (id: string, signal?: AbortSignal, refresh?: boolean) =>
		querySubscriptionQuota(id, signal, refresh).then((v) => accountQuotaSchema.parse(v)),
	builtIn: (force: boolean, signal?: AbortSignal) =>
		requestJson(
			"/provider/quota" + (force ? "?refresh=true" : ""),
			{ signal },
			(v) => z.object({ data: z.array(builtInQuotaAccountSchema) }).parse(v).data,
		),
	/** 权重编辑：服务端校验 0–1000000，null 表示恢复默认权重。 */
	updateWeight: (id: string, weight: number | null, signal?: AbortSignal) => updateSubscriptionAccount(id, { weight }, signal),
};
