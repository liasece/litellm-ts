<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import ProviderIdentityComponent from "../../providers/ui/ProviderIdentityComponent.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import type { Account, AccountQuotaState } from "../support/CliProxyModels";
import type { LogEntry } from "../../logs/support/LogsModels";
import { accountIdentity } from "../logic/AccountIdentityLogic";
import {
	formatResetCountdown,
	QUOTA_TONE_COLORS,
	isRemainingExhausted,
	quotaCountdownColor,
	quotaWindowPeriodSeconds,
	remainingTone,
	roundedRemainingPercent,
} from "../../formatting/logic/QuotaDisplayLogic";
import { useRelativeTimeClock } from "../../platform/stores/RelativeTimeClock";
import { activeRequestsForAccount, type ActiveRequestsTarget } from "../logic/ActiveRequestLogic";
import { accountHealthBadge } from "../logic/AccountHealthLogic";
import { effectiveSubscriptionState, subscriptionRenewalLabel } from "../logic/AccountSubscriptionLogic";
const props = withDefaults(defineProps<{ account: Account; quotaState: AccountQuotaState; activeRequests?: readonly LogEntry[] }>(), {
	activeRequests: () => [],
});
defineEmits<{ refresh: []; openRequests: [target: ActiveRequestsTarget] }>();
/**
 * 卡片只数本账号的在途请求，列表交给侧边窗口：归属规则在 ActiveRequestLogic 里，
 * 窗口打开时用同一份快照过滤，两处不会各算一套。
 */
const inFlightRequests = computed(() => activeRequestsForAccount(props.activeRequests, props.account.auth_index));
/** 卡片标题与在途请求窗口标题共用同一个显示名：邮箱优先，其次 label，最后 auth 文件名。 */
const identity = computed(() => accountIdentity(props.account, props.quotaState.data?.email) ?? props.account.label ?? props.account.key);
const now = useRelativeTimeClock();
/** 额度快照是实时事实，账号行只在取消/未订阅时保存状态；展示时优先取快照。 */
const subscriptionState = computed(() => effectiveSubscriptionState(props.account, props.quotaState));
/**
 * 当前限速/错误一行：有禁号、额度耗尽、冷却或刚失败时才有内容，正常情况下卡片不渲染它。
 * 排序与文案在 AccountHealthLogic 里，卡片只负责摆位置。
 */
const healthBadge = computed(() => accountHealthBadge(props.account, now.value, subscriptionState.value));
/** 供应商确认未订阅（取消续订或订阅结束）时，套餐名位置不再显示旧套餐。 */
const unsubscribed = computed(() => subscriptionState.value === "canceled" || subscriptionState.value === "canceling");
const subscriptionNotice = computed(() => {
	switch (subscriptionState.value) {
		case "canceled":
			return t("The provider reports no active subscription for this account. Renew it before using this account again.");
		case "canceling":
			return t("Renewal is canceled; the subscription stays active until the end of the current period.");
		default:
			return "";
	}
});
/** 供应商给出 active / canceling 时显示续订结论；canceled 由全宽提示与 health 行负责，不重复。 */
const renewalLabel = computed(() => subscriptionRenewalLabel(subscriptionState.value));
const quotaColor = (remaining: number | null) => QUOTA_TONE_COLORS[remainingTone(remaining)];
const date = (value: string | null) => (value ? new Date(value).toLocaleString() : undefined);
const exhaustedClass = (remaining: number | null) => (isRemainingExhausted(remaining) ? "cp-quota-window-name--exhausted" : "");
const resetLabel = (value: string | null) => {
	const countdown = formatResetCountdown(value, now.value);
	return countdown === null ? null : t("Resets {countdown}", { countdown });
};
/** 与 Usage 表格共用同一套倒计时颜色：时间底色 + 消耗超支的红色渐变。 */
const resetStyle = (window: { label: string; resets_at: string | null; remaining_percent: number | null }) => {
	const color = quotaCountdownColor(window.resets_at, quotaWindowPeriodSeconds(window.label), window.remaining_percent, now.value);
	return color ? { color } : undefined;
};
</script>
<template>
	<UiCard
		appearance="antd"
		size="small"
		class="cp-card cp-card-small cp-quota-card"
		data-cliproxy-quota-card="true"
		:data-provider="account.provider"
		:data-account="account.auth_index"
	>
		<template #title
			><div class="cp-quota-heading">
				<div class="cp-inline cp-gap-8">
					<ProviderIdentityComponent :provider="account.provider" /><strong class="cp-ellipsis" :title="identity">{{
						identity
					}}</strong>
				</div>
			</div></template
		>
		<template #extra
			><UiButton size="small" :loading="quotaState.status === 'loading'" @click="$emit('refresh')">{{
				t("Refresh")
			}}</UiButton></template
		>
		<!--
			账号当前的状态：被禁号、额度耗尽、调度冷却、刚失败过。没有问题时整行不渲染。
			提示语里放上游原因与模型，卡片本身只留一行，避免把日志塞进配额卡片。
		-->
		<p v-if="healthBadge" class="cp-quota-health" :class="'cp-quota-health--' + healthBadge.tone" :title="healthBadge.hint">
			<span class="cp-quota-health__dot" aria-hidden="true"></span>
			<strong class="cp-quota-health__label">{{ healthBadge.label }}</strong>
			<span class="cp-quota-health__detail">{{ healthBadge.detail }}</span>
		</p>
		<div v-if="quotaState.status === 'loading' && !quotaState.data" class="cp-quota-empty"><UiSpinner /></div>
		<div v-else-if="quotaState.status === 'idle'" class="cp-quota-empty">
			<span class="cp-secondary">{{ t("Quota has not been queried yet.") }}</span
			><UiButton @click="$emit('refresh')">{{ t("Load subscription quota") }}</UiButton>
		</div>
		<UiAlert
			v-else-if="quotaState.status === 'error' && !quotaState.data"
			type="error"
			:title="t('Quota query failed')"
			class="cp-alert-with-description"
			>{{ quotaState.error }}<UiButton size="small" danger @click="$emit('refresh')">{{ t("Retry") }}</UiButton></UiAlert
		>
		<div v-if="quotaState.data" class="cp-stack cp-gap-16">
			<div class="cp-inset">
				<div class="cp-between">
					<span class="cp-secondary">{{ t("Subscription plan") }}</span
					><strong>{{ unsubscribed ? t("Unsubscribed") : (quotaState.data.plan ?? "—") }}</strong>
				</div>
				<div v-if="quotaState.data.subscription_expires_at" class="cp-between cp-mt-4">
					<span class="cp-secondary">{{ t("Expires") }}</span
					><span>{{ date(quotaState.data.subscription_expires_at) }}</span>
				</div>
				<div v-if="renewalLabel" class="cp-between cp-mt-4">
					<span class="cp-secondary">{{ t("Renewal") }}</span
					><strong>{{ renewalLabel }}</strong>
				</div>
			</div>
			<UiAlert v-if="unsubscribed" type="warning" :title="t('Unsubscribed')">{{ subscriptionNotice }}</UiAlert>
			<div v-for="window in quotaState.data.windows" :key="window.id">
				<div class="cp-between cp-mb-4">
					<strong :class="exhaustedClass(window.remaining_percent)">{{ window.label }}</strong
					><span>{{
						roundedRemainingPercent(window.remaining_percent) === null
							? "—"
							: roundedRemainingPercent(window.remaining_percent) + t("% remaining")
					}}</span>
				</div>
				<div
					class="cp-progress"
					role="progressbar"
					:aria-label="window.label"
					:aria-valuenow="roundedRemainingPercent(window.remaining_percent) ?? 0"
					aria-valuemin="0"
					aria-valuemax="100"
				>
					<div
						:style="{
							width: (roundedRemainingPercent(window.remaining_percent) ?? 0) + '%',
							backgroundColor: quotaColor(window.remaining_percent),
						}"
					/>
				</div>
				<span
					v-if="resetLabel(window.resets_at)"
					:style="resetStyle(window)"
					:title="date(window.resets_at)"
					class="cp-secondary cp-xs"
					>{{ resetLabel(window.resets_at) }}</span
				>
			</div>
			<div v-for="balance in quotaState.data.balances" :key="balance.label + '-' + balance.unit" class="cp-between cp-balance">
				<strong>{{ balance.label }}</strong
				><span>{{
					balance.unit === "次可用"
						? balance.limit.toFixed(0) + " " + balance.unit
						: balance.used.toFixed(2) + " / " + balance.limit.toFixed(2) + " " + balance.unit
				}}</span>
			</div>
			<UiAlert
				v-if="!unsubscribed && quotaState.data.windows.length === 0 && quotaState.data.balances.length === 0"
				:title="t('This provider returned no quota windows or balances.')"
			/>
			<UiAlert
				v-if="quotaState.status === 'error'"
				type="warning"
				:title="t('Refresh failed; showing the previous result.')"
				class="cp-alert-with-description"
				>{{ quotaState.error }}</UiAlert
			>
			<div>
				<span class="cp-secondary cp-xs">{{ t("Updated") }} {{ date(quotaState.data.fetched_at) }}</span>
			</div>
		</div>
		<!--
			在途请求收进侧边窗口：卡片只留一个入口按钮，没有在途请求时整行不渲染，
			页面不会因为每张卡片都拖一块表格而变长。
		-->
		<div v-if="inFlightRequests.length" class="cp-quota-actions">
			<UiButton
				size="small"
				class="cp-quota-actions__inflight"
				:aria-label="t('Show the') + ' ' + inFlightRequests.length + ' ' + t('requests in progress on this account')"
				@click="$emit('openRequests', { account: account, identity: identity })"
			>
				{{ t("In progress ·") }} {{ inFlightRequests.length }}
			</UiButton>
		</div>
	</UiCard>
</template>
