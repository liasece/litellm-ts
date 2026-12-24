<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import type { UiTableActiveFilter } from "./UiTableFilterModels";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import ProviderLogo from "../../providers/ui/ProviderLogoComponent.vue";
import { getProviderLogoAndName } from "../../providers/logic/ProviderIdentityLogic";

withDefaults(defineProps<{ filters: readonly UiTableActiveFilter[]; clearLabel?: string }>(), { clearLabel: undefined });
const emit = defineEmits<{ remove: [key: string, value?: string]; clear: [] }>();

/**
 * 同一字段可以有多条条件（多选筛选），所以值也是 chip 身份的一部分。
 * 只按 key 做 key 会让第二个模型复用第一个 chip 的 vnode，图标和移除按钮都串行到错的行。
 */
function chipKey(filter: UiTableActiveFilter): string {
	return filter.key + "\u0000" + filter.value;
}
</script>

<template>
	<div v-if="filters.length" class="ui-active-filters" role="list" :aria-label="t('Active filters')">
		<span v-for="filter in filters" :key="chipKey(filter)" class="ui-active-filters__chip" role="listitem">
			<span class="ui-active-filters__label">{{ filter.label }}</span>
			<ModelName
				v-if="filter.iconModel"
				class="ui-active-filters__model"
				:title="filter.text"
				:model="filter.iconModel"
				:name="filter.text"
				:size="14"
				:truncate="true"
			/><template v-else-if="filter.iconProvider"
				><ProviderLogo
					:provider="getProviderLogoAndName(filter.iconProvider).displayName"
					:logo="getProviderLogoAndName(filter.iconProvider).logo"
				/><span class="ui-active-filters__value" :title="filter.text">{{ filter.text }}</span></template
			><span v-else class="ui-active-filters__value" :title="filter.text">{{ filter.text }}</span>
			<button
				type="button"
				class="ui-active-filters__remove"
				:aria-label="t('Remove') + ' ' + filter.label + ' ' + t('filter') + ' ' + filter.text"
				@click="emit('remove', filter.key, filter.value)"
			>
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
					<path stroke-linecap="round" d="M6 6l12 12M18 6L6 18" />
				</svg>
			</button>
		</span>
		<button type="button" class="ui-active-filters__clear" @click="emit('clear')">{{ clearLabel ?? t("Clear all") }}</button>
	</div>
</template>
