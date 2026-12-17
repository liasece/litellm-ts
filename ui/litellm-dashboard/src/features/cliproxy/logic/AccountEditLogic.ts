/** 可在管理面轮换 API key 的订阅来源；OAuth 账号的凭据由登录流程维护。 */
const API_KEY_SUBSCRIPTION_SOURCES = new Set(["commandcode", "opencode-go", "openkodo"]);

/** 编辑弹窗收集的账号字段。 */
export interface SubscriptionAccountEditValues {
	/** 账号显示名；空字符串表示清除，回退到邮箱或标签。 */
	displayName: string;
	/** 账号邮箱；空字符串表示清除。 */
	email: string;
	/** 新 API key；空字符串表示保持当前 key 不变。 */
	apiKey: string;
	weight: number | null;
	priority: number | null;
	enabled: boolean;
}

/**
 * 该账号能否在管理面修改 API key。
 * @param provider - 账号来源
 */
export function canEditSubscriptionApiKey(provider: string): boolean {
	return API_KEY_SUBSCRIPTION_SOURCES.has(provider.trim().toLowerCase());
}

/**
 * 把编辑弹窗的值映射为 PATCH /subscriptions/accounts/:id 的请求体。
 *
 * 留空的可选字段发 null 表示清除：名称回退到邮箱/label，邮箱回退到 label，权重回退到默认。
 * API key 留空表示保持原值，不发送该字段，避免把空字符串当成轮换后的 key。
 * @param values - 弹窗里的值
 */
export function subscriptionAccountUpdatePayload(values: SubscriptionAccountEditValues): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		display_name: values.displayName.trim() || null,
		email: values.email.trim() || null,
		weight: values.weight,
		priority: values.priority,
		disabled: !values.enabled,
	};
	const apiKey = values.apiKey.trim();
	if (apiKey) {
		payload["api_key"] = apiKey;
	}
	return payload;
}
