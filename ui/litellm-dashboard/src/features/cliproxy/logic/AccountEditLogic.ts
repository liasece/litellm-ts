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

/** 判断哪些字段被修改时需要的当前账号字段。 */
export interface SubscriptionAccountEditBaseline {
	readonly display_name?: string | null;
	readonly email?: string | null;
	readonly weight: number | null;
	readonly priority?: number | null;
	readonly disabled: boolean;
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
 * 只发送发生变化的字段：把 disabled=false 发给一个已启用的账号会被后端当成「重新启用」，
 * 清掉账号的失败状态；权重等字段同理不应被无意义的编辑覆盖。留空的可选字段发 null
 * 表示清除：名称回退到邮箱/label，邮箱回退到 label，权重回退到默认。API key 留空表示
 * 保持原值，不发送该字段，避免把空字符串当成轮换后的 key。
 * @param values - 弹窗里的值
 * @param current - 编辑前的账号字段
 */
export function subscriptionAccountUpdatePayload(
	values: SubscriptionAccountEditValues,
	current: SubscriptionAccountEditBaseline,
): Record<string, unknown> {
	const payload: Record<string, unknown> = {};
	const displayName = values.displayName.trim() || null;
	if (displayName !== (current.display_name?.trim() || null)) {
		payload["display_name"] = displayName;
	}
	const email = values.email.trim() || null;
	if (email !== (current.email?.trim() || null)) {
		payload["email"] = email;
	}
	if (values.weight !== current.weight) {
		payload["weight"] = values.weight;
	}
	if (values.priority !== (current.priority ?? 0)) {
		payload["priority"] = values.priority;
	}
	if (values.enabled === current.disabled) {
		payload["disabled"] = !values.enabled;
	}
	const apiKey = values.apiKey.trim();
	if (apiKey) {
		payload["api_key"] = apiKey;
	}
	return payload;
}
