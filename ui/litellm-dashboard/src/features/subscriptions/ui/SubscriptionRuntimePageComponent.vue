<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, reactive, watch } from "vue";
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import CliProxyTabs from "../../cliproxy/ui/CliProxyTabsComponent.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import { createCliProxyStore } from "../../cliproxy/stores/CliProxyStore";
import CliProxyOverview from "../../cliproxy/ui/CliProxyOverviewComponent.vue";
import CliProxyAccounts from "../../cliproxy/ui/CliProxyAccountsComponent.vue";
import CliProxyLogViewer from "../../cliproxy/ui/CliProxyLogViewerComponent.vue";
import CliProxyDialogs from "../../cliproxy/ui/CliProxyDialogsComponent.vue";
import "../../cliproxy/ui/CliProxyStyles.css";
const store = createCliProxyStore("runtime");
const state = store.state;
const visitedTabs = reactive(new Set(["overview"]));
watch(
	() => state.activeTab,
	(tab) => visitedTabs.add(tab),
);
const tabs = computed(() => [
	{ key: "overview", label: t("Overview") },
	{ key: "accounts", label: t("Accounts (") + state.accounts.length + ")" },
	{ key: "logs", label: t("Logs") },
]);
onMounted(store.start);
onBeforeUnmount(store.dispose);
</script>
<template>
	<div v-if="state.loading" class="cp-loading"><UiSpinner :size="32" /></div>
	<div v-else class="ui-page-stack cliproxy-page">
		<UiPageHeader :title="t('Subscription runtime')">
			<template #description>
				{{ t("Subscription execution runs inside LiteLLM; accounts, quota, models and logs are managed here.") }}
			</template>
		</UiPageHeader>
		<UiAlert v-if="state.status?.last_error" type="warning" :title="state.status.last_error" />
		<CliProxyTabs v-model="state.activeTab" :items="tabs" />
		<CliProxyOverview v-show="state.activeTab === 'overview'" :store="store" />
		<CliProxyAccounts v-if="visitedTabs.has('accounts')" v-show="state.activeTab === 'accounts'" :store="store" />
		<CliProxyLogViewer
			v-if="visitedTabs.has('logs')"
			v-show="state.activeTab === 'logs'"
			:entries="state.logs"
			:refreshing="state.busy === 'logs refresh'"
			can-refresh
			can-clear
			@refresh="store.reloadLogs"
			@clear="state.logs = []"
		/>
		<CliProxyDialogs :store="store" />
	</div>
</template>
