import { Providers, provider_map, subscription_provider_slugs } from "../../providers/data/ProviderCatalogData";

/** 第一方订阅 Provider 的公开 slug，与后端 SUBSCRIPTION_PROVIDERS 一致。 */
export const SUBSCRIPTION_PROVIDER_SLUGS = [
	subscription_provider_slugs.codex,
	subscription_provider_slugs.commandCode,
	subscription_provider_slugs.openCodeGo,
	subscription_provider_slugs.deveco,
	subscription_provider_slugs.openKodo,
	subscription_provider_slugs.kimi,
	subscription_provider_slugs.claude,
	subscription_provider_slugs.antigravity,
	subscription_provider_slugs.xai,
] as const;

const subscriptionSlugs = new Set<string>(SUBSCRIPTION_PROVIDER_SLUGS);

/** 订阅 Provider 账号来源；账号页与会话登录使用同一份映射。 */
export const SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES: Readonly<Record<string, string>> = {
	[subscription_provider_slugs.codex]: "codex",
	[subscription_provider_slugs.commandCode]: "commandcode",
	[subscription_provider_slugs.openCodeGo]: "opencode-go",
	[subscription_provider_slugs.deveco]: "deveco",
	[subscription_provider_slugs.openKodo]: "openkodo",
	[subscription_provider_slugs.kimi]: "kimi",
	[subscription_provider_slugs.claude]: "claude",
	[subscription_provider_slugs.antigravity]: "antigravity",
	[subscription_provider_slugs.xai]: "xai",
};

/**
 * 订阅 Provider 的上游管理入口。
 *
 * 套餐、账单和密钥都在供应商自己的控制台里改，网关只负责调用与记账。这里只放各家的
 * 官方控制台或账单首页，不按账号拼深链：账号标识各家不同，多数入口需要登录态，拼错的
 * 路径会被上游前端路由吞回首页，链接看起来能用但其实没有落到管理页。
 *
 * 两处例外写成账号入口而不是产品首页：DevEco Code 没有网页额度控制台，额度只在 CLI
 * 内展示，能管理账号与实名状态的是华为开发者个人中心；Antigravity 没有独立控制台域名，
 * 套餐与用量在它自己的 Web 应用设置里，个人和团队方案的管理入口也不在同一个域名。
 */
export const SUBSCRIPTION_PROVIDER_CONSOLE_URLS: Readonly<Record<string, string>> = {
	[subscription_provider_slugs.codex]: "https://chatgpt.com/settings/usage",
	[subscription_provider_slugs.commandCode]: "https://commandcode.ai/studio",
	[subscription_provider_slugs.openCodeGo]: "https://opencode.ai/console",
	[subscription_provider_slugs.deveco]: "https://developer.huawei.com/consumer/cn/personalcenter/overview",
	[subscription_provider_slugs.openKodo]: "https://openkodo.ai/dashboard",
	[subscription_provider_slugs.kimi]: "https://www.kimi.com/code/console",
	[subscription_provider_slugs.claude]: "https://claude.ai/settings/billing",
	[subscription_provider_slugs.antigravity]: "https://antigravity.google.com/",
	[subscription_provider_slugs.xai]: "https://grok.com/?_s=billing",
};

/**
 * 取订阅 Provider 的上游控制台地址；未登记的 slug 返回空串，界面据此不渲染入口。
 * @param providerSlug - 公开 Provider slug
 */
export function subscriptionProviderConsoleUrl(providerSlug: string): string {
	return SUBSCRIPTION_PROVIDER_CONSOLE_URLS[providerSlug.trim().toLowerCase()] ?? "";
}

/**
 * 订阅 Provider 的套餐、定价与用量窗口页面。
 *
 * 控制台是「已经买了什么、还剩多少」的地方，定价页是「还能买什么、额度怎么分」的地方。
 * 这里优先选同时给出档位价格与 5 小时/周窗口口径的页面，而不是只挂 Logo 和卖点的营销页：
 * 判断某个档位能不能覆盖工作负载，价格与窗口必须一起读。各家承载这些事实的页面类型不同
 * （OpenAI、CommandCode、OpenCode Go、OpenKodo、xAI 写成文档页，Claude 与 Antigravity
 * 直接写在价格页），所以两张表分开维护，不按域名或路径规律推导。
 *
 * 同一家的两个入口也经常不在一个域名下（Claude 的账单在 claude.ai、定价在 claude.com；
 * xAI 的账单在 grok.com、价格口径在 docs.grok.com）。
 *
 * DevEco Code 没有定价页：它的内置模型走华为开发者账号的免费通道（官方口径是单账号
 * 每分钟 50 次请求，未公布总量上限），充值、套餐和积分是华为云码道的另一套账号体系。
 * 指向码道的价格页会让读者以为在这里能买到 DevEco Code 的套餐，所以留空不渲染。
 *
 * 锚点指向页面里的用量小节：这些文档页顶部是导航与卖点，不落到小节读者要多翻一屏。
 */
export const SUBSCRIPTION_PROVIDER_PRICING_URLS: Readonly<Record<string, string>> = {
	[subscription_provider_slugs.codex]: "https://learn.chatgpt.com/docs/pricing#usage-limits",
	[subscription_provider_slugs.commandCode]: "https://commandcode.ai/docs/resources/pricing-limits#usage-limits",
	[subscription_provider_slugs.openCodeGo]: "https://opencode.ai/docs/console/go/#usage-limits",
	[subscription_provider_slugs.openKodo]: "https://openkodo.ai/docs/billing#usage-allowance",
	[subscription_provider_slugs.kimi]: "https://www.kimi.com/help/membership/membership-pricing",
	[subscription_provider_slugs.claude]: "https://claude.com/pricing",
	[subscription_provider_slugs.antigravity]: "https://antigravity.google/pricing",
	[subscription_provider_slugs.xai]: "https://docs.grok.com/x-subscription/pricing#plans-and-usage",
};

/**
 * 取订阅 Provider 的定价页地址；未登记的 slug 返回空串，界面据此不渲染入口。
 * @param providerSlug - 公开 Provider slug
 */
export function subscriptionProviderPricingUrl(providerSlug: string): string {
	return SUBSCRIPTION_PROVIDER_PRICING_URLS[providerSlug.trim().toLowerCase()] ?? "";
}

/**
 * 账号行保存的是来源名（例如 codex），名称和图标要回到公开 slug 才能从 Provider 目录查询。
 * 未登记的来源返回空串，由调用方按原始值兜底。
 */
export function subscriptionProviderSlugForSource(source: string): string {
	const normalized = source.trim().toLowerCase();
	return Object.entries(SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES).find(([, value]) => value === normalized)?.[0] ?? "";
}

/** 是否第一方订阅 Provider（公开 slug）。 */
export function isSubscriptionProviderSlug(value: unknown): boolean {
	return typeof value === "string" && subscriptionSlugs.has(value.trim().toLowerCase());
}

/**
 * 解析 Provider 选择值到公开 slug。
 * 目录接口发布 provider 名与 litellm_provider slug，两种输入都要能落到 slug。
 */
export function providerSlugFromValue(value: unknown): string {
	if (typeof value !== "string") return "";
	const raw = value.trim();
	if (!raw) return "";
	if (subscriptionSlugs.has(raw.toLowerCase())) return raw.toLowerCase();
	const byEnumName = Object.entries(Providers).find(([, name]) => name.toLowerCase() === raw.toLowerCase())?.[0];
	if (byEnumName && provider_map[byEnumName]) return provider_map[byEnumName];
	return provider_map[raw] ?? raw.toLowerCase();
}

/** Persist the upstream ID separately from its subscription account source. */
export function subscriptionModelName(providerSlug: string, upstreamId: string): string {
	const slug = providerSlug.trim().toLowerCase();
	const id = upstreamId.trim();
	return slug && id.toLowerCase().startsWith(slug + "/") ? id.slice(slug.length + 1) : id;
}

/** 模型页到订阅账号管理页的 URL（保持 dashboard 的 uiBase 与 legacy ?page= 路由）。 */
export function subscriptionAccountsHref(uiBase = "/ui", providerSlug = ""): string {
	const base = uiBase.replace(/\/+$/, "");
	const query = new URLSearchParams({ page: "subscriptions" });
	if (providerSlug) query.set("provider", providerSlug.trim().toLowerCase());
	return base + "/?" + query.toString();
}
