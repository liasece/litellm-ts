import { getServerRootPath } from "../../platform/support/ApiEnvironmentSupport";
import { getProviderBrand } from "../../providers/logic/ProviderBrands";
import { getProviderLogoAndName } from "../../providers/logic/ProviderIdentityLogic";
import { isSubscriptionProviderSlug, subscriptionAccountsHref } from "../../subscriptions/logic/SubscriptionProviderLogic";
import type { LogUpstreamAccount } from "../support/LogsModels";

/** 账号行左侧需要的品牌标识。 */
export interface UpstreamAccountBrand {
	/** 品牌短名，用于图片 alt 与无 logo 时的首字母兜底。 */
	readonly displayName: string;
	/** 品牌图片地址；空字符串表示没有专用素材。 */
	readonly logo: string;
}

/**
 * 账号所属 Provider 的品牌。
 *
 * 订阅账号的 provider 是订阅 source（`codex`、`opencode-go`），按订阅品牌表解析；
 * Credential 的 provider 是部署 provider（`openai`、`minimax`），走通用 Provider 目录。
 * 未知 provider 保留原名并交给 ProviderLogo 用首字母兜底，不因此隐藏账号行。
 * @param account - 详情接口返回的最终上游账号
 */
export function upstreamAccountBrand(account: LogUpstreamAccount): UpstreamAccountBrand {
	if (account.kind === "subscription") {
		const brand = getProviderBrand(account.provider);
		return { displayName: brand.label, logo: brand.logo };
	}
	return getProviderLogoAndName(account.provider);
}

/**
 * 订阅账号在 Subscriptions 页的深链；Credential 没有对应的账号页，返回 null。
 *
 * 页面用 `?provider=<公开 slug>` 定位到具体 Provider 板块。日志行的
 * `custom_llm_provider` 就是订阅部署的公开 slug，因此直接用它：账号上的 provider 是
 * 订阅 source（如 `codex`），不是页面路由接受的枚举值。
 * @param account - 详情接口返回的最终上游账号
 * @param deploymentProvider - 日志行的 `custom_llm_provider`
 */
export function upstreamAccountSettingsHref(account: LogUpstreamAccount, deploymentProvider: string | null | undefined): string | null {
	if (account.kind !== "subscription") {
		return null;
	}
	const slug = typeof deploymentProvider === "string" ? deploymentProvider.trim().toLowerCase() : "";
	if (!isSubscriptionProviderSlug(slug)) {
		return null;
	}
	const root = getServerRootPath().replace(/\/+$/, "");
	return subscriptionAccountsHref((root === "/" ? "" : root) + "/ui", slug);
}
