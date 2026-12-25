<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import { messageManager } from "../../notifications/logic/MessageManager";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { keyDate } from "../render/KeyTablePresentation";
import type { KeyCatalog, VirtualKey } from "../support/VirtualKeyModels";
import KeyUserCell from "./KeyUserCellComponent.vue";

const props = withDefaults(
	defineProps<{
		rows: readonly VirtualKey[];
		catalog: KeyCatalog;
		loading: boolean;
		emptyText: string;
		hasFilters?: boolean;
		canCreate?: boolean;
		pendingToken?: string;
		canModify?: (key: VirtualKey) => boolean;
	}>(),
	{ hasFilters: false, canCreate: false, pendingToken: "", canModify: () => false },
);
const emit = defineEmits<{
	select: [key: VirtualKey];
	toggleEnabled: [key: VirtualKey, enabled: boolean];
	clearFilters: [];
	create: [];
}>();
const formatMoney = useMoneyFormatter();
const hasRows = computed(() => props.rows.length > 0);
function teamName(key: VirtualKey): string {
	const id = key.team_id;
	if (!id) return "-";
	return props.catalog.teams.find((team) => team.team_id === id)?.team_alias || id;
}
function organizationName(key: VirtualKey): string {
	const id = key.org_id ?? key.organization_id;
	if (!id) return "-";
	return props.catalog.organizations.find((org) => org.organization_id === id)?.organization_alias || id;
}
function budget(key: VirtualKey): string {
	return key.max_budget === null || key.max_budget === undefined ? t("Unlimited") : formatMoney(key.max_budget, 4);
}
function spend(key: VirtualKey): string {
	return formatMoney(key.spend ?? 0, 4);
}
function alias(key: VirtualKey): string {
	return key.key_alias || key.key_name || t("Untitled key");
}
function modelsText(key: VirtualKey): string {
	const models = key.models ?? [];
	return models.length ? models.join(" · ") : "All Proxy Models";
}
function lastActive(key: VirtualKey): string {
	return key.last_active ? keyDate(key.last_active, t("Unknown")) : t("Unknown");
}
function copyToken(key: VirtualKey): void {
	void copyText(key.token)
		.then(() => messageManager.success(t("Copied!")))
		.catch(() => undefined);
}
</script>

<template>
	<div v-if="loading" class="vk-cards-state">{{ t("Loading keys...") }}</div>
	<div v-else-if="!hasRows" class="vk-cards-state">
		<p>{{ emptyText }}</p>
		<div class="vk-empty-actions">
			<UiButton v-if="hasFilters" @click="emit('clearFilters')">{{ t("Clear filters") }}</UiButton>
			<UiButton v-else-if="canCreate" variant="primary" @click="emit('create')"
				><template #icon><UiLucideIcon name="Plus" :size="14" /></template>{{ t("Create key") }}</UiButton
			>
		</div>
	</div>
	<ul v-else class="vk-cards">
		<li v-for="key in rows" :key="key.token" class="vk-card" @click="emit('select', key)">
			<div class="vk-card__head">
				<div class="vk-card__identity">
					<span class="vk-card__alias" :title="alias(key)">{{ alias(key) }}</span>
					<span class="vk-card__id" :title="key.token">{{ key.token || "-" }}</span>
				</div>
				<div class="vk-card__status" @click.stop>
					<UiSwitch
						:model-value="key.blocked !== true"
						:label="t('Enabled') + ' ' + (key.key_alias || key.token)"
						:loading="pendingToken === key.token"
						:disabled="Boolean(pendingToken) || !canModify(key)"
						@update:model-value="emit('toggleEnabled', key, $event)"
						>{{ key.blocked === true ? t("Disabled") : t("Enabled") }}</UiSwitch
					>
				</div>
			</div>
			<dl class="vk-card__facts">
				<div class="vk-card__fact">
					<dt>{{ t("User") }}</dt>
					<dd>
						<KeyUserCell
							:user-id="key.user_id"
							:user-alias="key.user?.user_alias"
							:user-email="key.user?.user_email ?? key.user_email"
						/>
					</dd>
				</div>
				<div class="vk-card__fact">
					<dt>{{ t("Spend") }}</dt>
					<dd class="vk-card__money">
						{{ spend(key) }} <span class="vk-card__budget">/ {{ budget(key) }}</span>
					</dd>
				</div>
				<div class="vk-card__fact">
					<dt>{{ t("Team") }}</dt>
					<dd class="vk-card__ellipsis" :title="teamName(key)">{{ teamName(key) }}</dd>
				</div>
				<div class="vk-card__fact">
					<dt>{{ t("Org") }}</dt>
					<dd class="vk-card__ellipsis" :title="organizationName(key)">{{ organizationName(key) }}</dd>
				</div>
				<div class="vk-card__fact vk-card__fact--wide">
					<dt>{{ t("Models") }}</dt>
					<dd class="vk-card__ellipsis" :title="modelsText(key)">{{ modelsText(key) }}</dd>
				</div>
			</dl>
			<div class="vk-card__foot">
				<span class="vk-card__meta">{{ t("Created") }} {{ keyDate(key.created_at, "-") }}</span>
				<span v-if="key.last_active" class="vk-card__meta">{{ t("Last active") }} {{ lastActive(key) }}</span>
				<button
					type="button"
					class="vk-card__copy"
					:aria-label="t('Copy Key ID')"
					:title="t('Copy Key ID')"
					@click.stop="copyToken(key)"
				>
					<UiIcon name="CopyOutlined" :size="14" /><span>{{ t("Copy Key ID") }}</span>
				</button>
			</div>
		</li>
	</ul>
</template>
