<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from "vue";
import { t } from "../../platform/i18n/Locale";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import UiDrawer from "../../platform/ui/UiDrawer.vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import UiEmptyState from "../../platform/ui/UiEmptyState.vue";
import { localLogTime } from "../../logs/logic/LogsPresentationLogic";
import { orderLineageBranches } from "../../logs/logic/SessionTimelineMergeLogic";
import type { SessionGroupRef } from "../../logs/support/LogsModels";
import SessionTimelinePanelComponent from "../../logs/ui/details/session/SessionTimelinePanelComponent.vue";
import { SESSION_DETAIL_TABS, type SessionDetailTab, type SessionRow } from "../support/SessionsModels";
import { createSessionDetailStore } from "../stores/SessionDetailStore";
import { sessionHealthLabel, sessionTitle, shortSessionId } from "../logic/SessionPresentation";
import { evidenceText, shortBranch } from "../logic/SessionDetailLogic";
import SessionRequestsComponent from "./SessionRequestsComponent.vue";
import "./SessionDetailStyles.css";
const SessionUsageComponent = defineAsyncComponent(() => import("./SessionUsageComponent.vue"));
const props = withDefaults(
	defineProps<{
		open: boolean;
		sessionGroup: SessionGroupRef;
		teamId?: string;
		branchId?: string;
		tab?: SessionDetailTab;
		revision?: number;
		row?: SessionRow;
	}>(),
	{ tab: "conversation", row: undefined, teamId: undefined, branchId: undefined, revision: 0 },
);
const emit = defineEmits<{
	close: [];
	"update:tab": [key: SessionDetailTab];
	"update:branchId": [id: string | undefined];
	"open-log": [id: string];
}>();
const money = useMoneyFormatter();
const store = createSessionDetailStore();
const { state } = store;
const root = ref<HTMLElement>();
const timeline = ref<InstanceType<typeof SessionTimelinePanelComponent>>();
function refresh() {
	void store.refresh();
	void timeline.value?.refresh();
}
const tree = computed(() => orderLineageBranches(state.data?.branches ?? []));
const currentRow = computed(() =>
	props.row?.session_group_type === props.sessionGroup.type && props.row.session_group_id === props.sessionGroup.id && !state.denied
		? props.row
		: undefined,
);
const tabs = computed(() => [
	{ key: "conversation", label: t("Conversation") },
	{ key: "branches", label: t("Branch tree"), count: state.data?.branches.length },
	{ key: "usage", label: t("Usage") },
	{
		key: "requests",
		label: t("Requests"),
		count: props.branchId
			? state.data?.branches.find((b) => b.branch_id === props.branchId)?.request_count
			: currentRow.value?.request_count,
	},
]);
function selectTab(key: string) {
	const tab = SESSION_DETAIL_TABS.find((item) => item === key);
	if (tab) emit("update:tab", tab);
}
function selectBranch(id: string) {
	emit("update:branchId", id);
	emit("update:tab", "conversation");
}
watch(
	[() => props.open, () => props.sessionGroup.id, () => props.sessionGroup.type, () => props.teamId, () => props.branchId],
	() => {
		void store.bind(props.open ? { group: props.sessionGroup, teamId: props.teamId, branchId: props.branchId } : undefined);
	},
	{ immediate: true },
);
watch(
	// 列表接收所有会话的通知，避免每次无关请求都重新聚合打开的会话。
	() => {
		const row = currentRow.value;
		return row
			? [
					row.request_count,
					row.active_count,
					row.branch_count,
					row.compression_count,
					row.total_tokens,
					row.spend,
					row.last_seen,
					row.health.join(","),
				].join("|")
			: props.revision;
	},
	() => {
		if (props.open) void store.refresh();
	},
);
watch(
	[() => props.tab, () => props.open, () => props.sessionGroup.id, () => props.branchId],
	() => {
		const body = root.value?.closest(".ui-drawer__body");
		if (body) body.scrollTop = 0;
	},
	{ flush: "post" },
);
onBeforeUnmount(store.close);
</script>

<template>
	<UiDrawer
		:open="open"
		flush
		class="session-simulation-drawer session-detail"
		width="min(1180px, calc(100vw - 32px))"
		:title="t('Session details')"
		@close="$emit('close')"
	>
		<template #title>
			<span class="session-simulation-title">{{ currentRow ? sessionTitle(currentRow) : t("Session details") }}</span>
			<span class="session-simulation-id">{{ shortSessionId(sessionGroup.id) }}</span>
		</template>
		<template #extra
			><UiButton size="small" :loading="state.loading" @click="refresh">{{ t("Refresh") }}</UiButton></template
		>
		<div v-if="open" ref="root" class="sd-body" data-testid="session-detail">
			<div class="sd-overview">
				<div v-if="currentRow" class="sd-meta">
					<UiTag v-if="currentRow.legacy">{{ t("Legacy") }}</UiTag>
					<span v-if="currentRow.clients.length">{{ currentRow.clients.join(" · ") }}</span>
					<span
						><b>{{ currentRow.request_count.toLocaleString() }}</b> {{ t("Requests") }}</span
					>
					<span
						><b>{{ currentRow.total_tokens.toLocaleString() }}</b> {{ t("Tokens") }}</span
					>
					<b>{{ money(currentRow.spend) }}</b>
					<UiTag v-if="currentRow.active_count" color="processing">{{ t("In flight") }} · {{ currentRow.active_count }}</UiTag>
				</div>
				<UiAlert
					v-if="state.error"
					type="error"
					:title="state.denied ? t('Session unavailable or access denied') : t('Could not load session details')"
				>
					<template #action
						><UiButton size="small" @click="store.refresh()">{{ t("Retry") }}</UiButton></template
					>
				</UiAlert>
				<details v-if="state.data?.anomalies.length" class="sd-health">
					<summary>
						{{ t("Health signals") }} · {{ state.data.anomalies.length }} <span>{{ t("Review evidence") }}</span>
					</summary>
					<div v-for="item in state.data.anomalies" :key="item.code" class="sd-evidence">
						<div>
							<strong>{{ sessionHealthLabel(item.code) }} · {{ item.count.toLocaleString() }}</strong>
							<p>{{ evidenceText(item) }}</p>
							<span
								>{{ localLogTime(item.startTime)
								}}<template v-if="item.branch_id"> · {{ t("Branch") }} {{ shortBranch(item.branch_id) }}</template></span
							>
						</div>
						<UiButton size="small" @click="emit('open-log', item.request_id)">{{ t("View Log") }}</UiButton>
					</div>
				</details>
			</div>
			<div class="sd-tabs">
				<UiTabs :items="tabs" :model-value="tab" :label="t('Session details')" @update:model-value="selectTab" />
				<div v-if="branchId && (state.denied || tab === 'conversation' || tab === 'requests')" class="sd-selected">
					<span
						>{{ t("Branch") }} <code>{{ shortBranch(branchId) }}</code></span
					>
					<UiButton variant="link" size="small" @click="emit('update:branchId', undefined)">{{
						t("Show all branches")
					}}</UiButton>
				</div>
			</div>
			<template v-if="!state.denied">
				<SessionTimelinePanelComponent
					v-if="tab === 'conversation'"
					ref="timeline"
					:open="open"
					:session-group="sessionGroup"
					:team-id="teamId"
					:branch-id="branchId"
					managed-lineage
					@open-log="emit('open-log', $event.request_id)"
				/>
				<div v-else-if="!state.data && state.loading" class="sd-load"><UiSpinner />{{ t("Loading...") }}</div>
				<section v-else-if="state.data" class="sd-panel">
					<template v-if="tab === 'branches'">
						<UiEmptyState v-if="!tree.length" :description="t('No branch information is available for these requests.')" />
						<template v-else>
							<div class="sd-heading">
								<strong>{{ t("Branch tree") }}</strong
								><span>{{ t("Select a branch to view its conversation.") }}</span>
							</div>
							<div class="sd-tree">
								<article
									v-for="{ branch, depth } in tree"
									:key="branch.branch_id"
									:style="{ '--sd-depth': depth }"
									:class="{ 'sd-active': branchId === branch.branch_id }"
								>
									<div class="sd-node">
										<button
											type="button"
											:aria-pressed="branchId === branch.branch_id"
											:title="branch.branch_id"
											@click="selectBranch(branch.branch_id)"
										>
											<code>{{ shortBranch(branch.branch_id) }}</code>
											<span v-if="branch.parent_branch_id && branch.reason === 'fork'">{{
												t("History diverged from {parent} after {depth} shared messages.", {
													parent: shortBranch(branch.parent_branch_id),
													depth: branch.base_depth,
												})
											}}</span>
											<span v-else>{{ branch.reason === "root" ? t("Root branch") : t("Origin unavailable") }}</span>
										</button>
										<div class="sd-muted">
											{{ localLogTime(branch.created_at) }} · {{ branch.request_count.toLocaleString() }}
											{{ t("Requests") }} · {{ branch.total_tokens.toLocaleString() }} {{ t("Tokens") }} ·
											{{ money(branch.spend) }}
										</div>
									</div>
									<UiButton
										v-if="branch.first_request_id"
										size="small"
										variant="link"
										@click="emit('open-log', branch.first_request_id)"
										>{{ t("First request") }}</UiButton
									>
								</article>
							</div>
						</template>
					</template>
					<template v-else-if="tab === 'usage'">
						<SessionUsageComponent
							v-if="state.data.usage.length"
							:points="state.data.usage"
							@open-log="emit('open-log', $event)"
						/>
						<UiEmptyState v-else :description="t('No settled usage yet.')" />
					</template>
					<SessionRequestsComponent
						v-else
						:requests="state.data.requests"
						:has-more="!!state.data.next_cursor"
						:loading="state.paging"
						@open-log="emit('open-log', $event)"
						@more="store.more()"
					/>
				</section>
			</template>
		</div>
	</UiDrawer>
</template>
