<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import type { ComparisonSettings } from "../../support/PlaygroundCompareModels";
import type { ComparisonInstance, PlaygroundCompareStore } from "../../stores/PlaygroundCompareStore";
import type { UiValue } from "../../../platform/support/UiTypes";
import { modelOptions } from "../../data/PlaygroundEndpointData";
import UiSelect from "../../../platform/ui/UiSelect.vue";
import UiCheckbox from "../../../platform/ui/UiCheckbox.vue";
import UiPopover from "../../../platform/ui/UiPopover.vue";
import UiLucideIcon from "../../../platform/ui/UiLucideIcon.vue";
import PlaygroundComparisonMessagesComponent from "./PlaygroundComparisonMessagesComponent.vue";
const props = defineProps<{ comparison: ComparisonInstance; store: PlaygroundCompareStore }>(),
	popover = ref<InstanceType<typeof UiPopover>>();
const options = computed(() => modelOptions(props.store.catalog.state.models));
function array(value: UiValue | UiValue[] | null) {
	return value === null ? [] : (Array.isArray(value) ? value : [value]).map(String);
}
function setting<K extends keyof ComparisonSettings>(key: K, value: ComparisonSettings[K]) {
	props.store.settings(props.comparison.id, key, value);
}
function numeric(event: Event) {
	return Number((event.target as HTMLInputElement).value);
}
</script>
<template>
	<section class="pg-compare-panel">
		<header>
			<div class="pg-compare-panel__selection">
				<div class="pg-grow">
					<UiSelect
						:model-value="comparison.model || null"
						:options="options"
						:loading="store.catalog.state.loading"
						searchable
						:placeholder="t('Select a model')"
						@update:model-value="store.update(comparison.id, { model: String($event || '') })"
					/>
				</div>
				<UiPopover ref="popover" trigger="click" placement="bottom"
					><button type="button" :aria-label="t('Comparison settings')"><UiLucideIcon name="Settings" :size="18" /></button
					><template #content
						><div class="pg-compare-settings">
							<button
								type="button"
								class="pg-compare-settings__close"
								:aria-label="t('Close comparison settings')"
								@click="popover?.hide()"
							>
								<UiLucideIcon name="X" :size="14" /></button
							><UiCheckbox
								:model-value="comparison.applyAcrossModels"
								@update:model-value="store.sync(comparison.id, $event)"
								>{{ t("Sync Settings Across Models") }}</UiCheckbox
							>
							<hr />
							<h4>{{ t("General Settings") }}</h4>
							<label
								>{{ t("Tags")
								}}<UiSelect
									:model-value="comparison.tags"
									clearable
									max-tag-count="responsive"
									:options="[]"
									multiple
									searchable
									creatable
									:token-separators="[',']"
									:placeholder="t('Select or create tags')"
									@update:model-value="setting('tags', array($event))"
							/></label>
							<h4>{{ t("Advanced Settings") }}</h4>
							<UiCheckbox
								:model-value="comparison.useAdvancedParams"
								@update:model-value="setting('useAdvancedParams', $event)"
								>{{ t("Use Advanced Parameters") }}</UiCheckbox
							>
							<div :style="{ opacity: comparison.useAdvancedParams ? 1 : 0.4 }">
								<label
									><div class="pg-between">
										{{ t("Temperature") }}<span>{{ comparison.temperature.toFixed(2) }}</span>
									</div>
									<input
										type="range"
										:value="comparison.temperature"
										:aria-label="t('Comparison temperature')"
										min="0"
										max="2"
										step=".01"
										:disabled="!comparison.useAdvancedParams"
										@input="setting('temperature', numeric($event))" /></label
								><label
									><div class="pg-between">
										{{ t("Max Tokens") }}<span>{{ comparison.maxTokens }}</span>
									</div>
									<input
										type="range"
										:value="comparison.maxTokens"
										:aria-label="t('Comparison max tokens')"
										min="1"
										max="32768"
										step="1"
										:disabled="!comparison.useAdvancedParams"
										@input="setting('maxTokens', numeric($event))"
								/></label>
							</div></div></template
				></UiPopover>
			</div>
			<button
				v-if="store.state.comparisons.length > 1"
				type="button"
				class="pg-compare-panel__remove"
				:aria-label="t('Remove comparison')"
				@click="store.remove(comparison.id)"
			>
				<UiLucideIcon name="X" :size="18" />
			</button>
		</header>
		<div class="pg-compare-panel__messages">
			<PlaygroundComparisonMessagesComponent :messages="comparison.history.state.messages" :loading="comparison.loading" />
		</div>
	</section>
</template>
