<script setup lang="ts">
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import ProviderIdentityComponent from "../../providers/ui/ProviderIdentityComponent.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import type { Account, AccountQuotaState } from "../support/CliProxyModels";
import { accountIdentity } from "../logic/AccountIdentityLogic";
import {
	formatResetCountdown,
	QUOTA_TONE_COLORS,
	isRemainingExhausted,
	quotaCountdownColor,
	quotaWindowPeriodSeconds,
	remainingTone,
	roundedRemainingPercent,
} from "../../platform/logic/QuotaDisplayLogic";
import { useRelativeTimeClock } from "../../platform/stores/RelativeTimeClock";
defineProps<{ account: Account; quotaState: AccountQuotaState }>();
defineEmits<{ refresh: [] }>();
const now = useRelativeTimeClock();
const quotaColor = (remaining: number | null) => QUOTA_TONE_COLORS[remainingTone(remaining)];
const date = (value: string | null) => (value ? new Date(value).toLocaleString() : undefined);
const exhaustedClass = (remaining: number | null) => (isRemainingExhausted(remaining) ? "cp-quota-window-name--exhausted" : "");
const resetLabel = (value: string | null) => {
	const countdown = formatResetCountdown(value, now.value);
	return countdown === null ? null : `Resets ${countdown}`;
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
	>
		<template #title
			><div class="cp-quota-heading">
				<div class="cp-inline cp-gap-8">
					<ProviderIdentityComponent :provider="account.provider" /><strong
						class="cp-ellipsis"
						:title="accountIdentity(account, quotaState.data?.email) ?? account.label ?? account.key"
						>{{ accountIdentity(account, quotaState.data?.email) ?? account.label ?? account.key }}</strong
					>
				</div>
			</div></template
		>
		<template #extra
			><UiButton size="small" :loading="quotaState.status === 'loading'" @click="$emit('refresh')">Refresh</UiButton></template
		>
		<div v-if="quotaState.status === 'loading' && !quotaState.data" class="cp-quota-empty"><UiSpinner /></div>
		<div v-else-if="quotaState.status === 'idle'" class="cp-quota-empty">
			<span class="cp-secondary">Quota has not been queried yet.</span
			><UiButton @click="$emit('refresh')">Load subscription quota</UiButton>
		</div>
		<UiAlert
			v-else-if="quotaState.status === 'error' && !quotaState.data"
			type="error"
			title="Quota query failed"
			class="cp-alert-with-description"
			>{{ quotaState.error }}<UiButton size="small" danger @click="$emit('refresh')">Retry</UiButton></UiAlert
		>
		<div v-if="quotaState.data" class="cp-stack cp-gap-16">
			<div class="cp-inset">
				<div class="cp-between">
					<span class="cp-secondary">Subscription plan</span><strong>{{ quotaState.data.plan ?? "—" }}</strong>
				</div>
				<div v-if="quotaState.data.subscription_expires_at" class="cp-between cp-mt-4">
					<span class="cp-secondary">Expires</span><span>{{ date(quotaState.data.subscription_expires_at) }}</span>
				</div>
			</div>
			<div v-for="window in quotaState.data.windows" :key="window.id">
				<div class="cp-between cp-mb-4">
					<strong :class="exhaustedClass(window.remaining_percent)">{{ window.label }}</strong
					><span>{{
						roundedRemainingPercent(window.remaining_percent) === null
							? "—"
							: roundedRemainingPercent(window.remaining_percent) + "% remaining"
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
				v-if="quotaState.data.windows.length === 0 && quotaState.data.balances.length === 0"
				title="This provider returned no quota windows or balances."
			/>
			<UiAlert
				v-if="quotaState.status === 'error'"
				type="warning"
				title="Refresh failed; showing the previous result."
				class="cp-alert-with-description"
				>{{ quotaState.error }}</UiAlert
			>
			<div>
				<span class="cp-secondary cp-xs">Updated {{ date(quotaState.data.fetched_at) }}</span>
			</div>
		</div>
	</UiCard>
</template>
