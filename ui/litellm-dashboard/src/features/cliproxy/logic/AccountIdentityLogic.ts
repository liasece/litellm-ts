import type { Account } from "../support/CliProxyModels";

/**
 * 管理面展示的账号身份。
 *
 * 管理员设置的 display_name 最优先；未设置时 OAuth 账号使用邮箱，CommandCode 等
 * Key 型账号的邮箱由额度接口的 whoami 返回，账号文件尚未回写时先用 `quotaEmail`。
 * 没有邮箱时才回退到管理员保存的标签；都缺失时返回 null，由调用方决定回退到文件名或占位符。
 */
export function accountIdentity(account: Pick<Account, "display_name" | "email" | "label">, quotaEmail?: string | null): string | null {
	return account.display_name?.trim() || account.email?.trim() || quotaEmail?.trim() || account.label?.trim() || null;
}
