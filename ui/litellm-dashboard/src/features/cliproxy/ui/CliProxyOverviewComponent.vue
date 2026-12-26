<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import type { CliProxyStore } from "../stores/CliProxyStore";
import type { ActiveRequestsTarget } from "../logic/ActiveRequestLogic";
import type { LogEntry } from "../../logs/support/LogsModels";
import { currentUiBase, requestLogHref } from "../../logs/logic/LogNavigationLogic";
import CliProxyQuotaCard from "./CliProxyQuotaCardComponent.vue";
import CliProxyActiveRequestsDrawer from "./CliProxyActiveRequestsDrawerComponent.vue";
import CliProxyLogViewer from "./CliProxyLogViewerComponent.vue";
const props = defineProps<{ store: CliProxyStore }>();
const router = useRouter();
const state = props.store.state;
/**
 * 在途请求的侧边窗口整页只有一个，卡片只负责告诉页面「哪个账号被点开了」；窗口里的行
 * 跳到日志页详情抽屉，和 Subscriptions 页保持同一处落点。
 */
const requestsTarget = ref<ActiveRequestsTarget | null>(null);
function openRequest(log: LogEntry) {
	requestsTarget.value = null;
	void router.push(requestLogHref(log.request_id, currentUiBase()));
}
const stateColor = computed(() =>
	state.status?.state === "running"
		? "green"
		: ["starting", "updating"].includes(state.status?.state ?? "")
			? "blue"
			: state.status?.state === "stopped"
				? "default"
				: "red",
);
const quotaRefreshing = computed(() => state.accounts.some((account) => state.quotaStates[account.auth_index]?.status === "loading"));
</script>
<template>
	<div class="cp-stack cp-gap-16">
		<UiCard appearance="antd" size="small" class="cp-card cp-card-small"
			><div class="cp-status-grid">
				<div class="cp-status-cell">
					<span class="cp-secondary cp-xs cp-block">{{ t("State") }}</span
					><UiTag :color="stateColor" class="cp-mt-4">{{ state.status?.state ?? "unknown" }}</UiTag>
				</div>
				<div class="cp-status-cell">
					<span class="cp-secondary cp-xs cp-block">{{ t("Health") }}</span
					><UiTag :color="state.status?.health === 'healthy' ? 'green' : 'red'" class="cp-mt-4">{{
						state.status?.health ?? "unknown"
					}}</UiTag>
				</div>
				<div class="cp-status-cell">
					<span class="cp-secondary cp-xs cp-block">{{ t("Engine") }}</span
					><strong class="cp-block cp-mt-4 cp-ellipsis">{{ t("In-process") }}</strong>
				</div>
				<div class="cp-status-cell">
					<span class="cp-secondary cp-xs cp-block">{{ t("Accounts") }}</span
					><strong class="cp-block cp-mt-4 cp-ellipsis">{{ state.accounts.length }}</strong>
				</div>
			</div></UiCard
		>
		<div class="cp-between cp-wrap cp-gap-12 cp-quota-toolbar">
			<div>
				<strong>{{ t("Subscription quota") }}</strong
				><span class="cp-secondary cp-xs cp-block">{{
					t("Current plan and remaining usage for every managed CLI subscription account.")
				}}</span>
			</div>
			<UiButton
				size="small"
				:loading="quotaRefreshing"
				:disabled="state.accounts.length === 0"
				@click="store.refreshAllQuotas(true)"
				>{{ t("Refresh all") }}</UiButton
			>
		</div>
		<UiAlert v-if="state.accounts.length === 0" :title="t('No OAuth accounts')" class="cp-alert-with-description">{{
			t("Add an account in the OAuth accounts tab before querying subscription quota.")
		}}</UiAlert>
		<div v-else class="cp-quota-grid">
			<CliProxyQuotaCard
				v-for="account in state.accounts"
				:key="account.auth_index"
				:account="account"
				:quota-state="state.quotaStates[account.auth_index] ?? { status: 'idle' }"
				:active-count="store.activeCounts.value.get(account.auth_index) ?? 0"
				@refresh="store.loadQuota(account, true)"
				@open-requests="requestsTarget = $event"
			/>
		</div>
		<CliProxyActiveRequestsDrawer
			:target="requestsTarget"
			:requests="state.activeRequests"
			@close="requestsTarget = null"
			@select="openRequest"
		/>
		<CliProxyLogViewer
			:entries="state.logs"
			compact
			:refreshing="state.busy === 'logs refresh'"
			can-refresh
			can-view-all
			@refresh="store.reloadLogs"
			@view-all="state.activeTab = 'logs'"
		/>
	</div>
</template>
