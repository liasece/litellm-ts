<script setup lang="ts">
import { t, locale } from "@/features/platform/i18n/Locale";
import { computed, onMounted, ref } from "vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import { usePriceDisplayStore } from "../../formatting/stores/PriceDisplayStore";
import ProviderLogo from "../../providers/ui/ProviderLogoComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { getProviderLogoAndName } from "../../providers/logic/ProviderIdentityLogic";
import { deploymentIconProps, modelDisplayName, modelPriceIdentity } from "../logic/ModelDataLogic";
import UpstreamModelHint from "./UpstreamModelHintComponent.vue";
import { UPSTREAM_PRICE_FIELDS } from "../support/UpstreamModelInfoModels";
import { formatTokenCount } from "../support/UpstreamModelInfoModels";
import { modelOptions, type DisplayProxyModel } from "../support/ModelModels";
const props = defineProps<{ model: DisplayProxyModel }>();
const price = usePriceDisplayStore(),
	error = ref("");
const id = computed(() => props.model.model_info.id ?? props.model.model_name);
onMounted(() => void price.ensureRates());
const currencies = computed(() =>
	[
		...new Set([
			"USD",
			"CNY",
			"EUR",
			"GBP",
			"JPY",
			"HKD",
			"SGD",
			...Object.keys(price.state.exchange?.rates ?? {}),
			price.state.settings.currency,
			price.state.settings.modelCurrencies[id.value],
		]),
	]
		.filter(Boolean)
		.sort(),
);
const items = computed(() => [
	{ field: "provider", label: t("Provider"), value: props.model.provider },
	{ field: "model", label: t("LiteLLM Model"), value: props.model.litellm_model_name },
	{
		label: t("Input / 1M"),
		value: props.model.input_cost != null ? price.format(props.model.input_cost, 4, modelPriceIdentity(props.model)) : null,
		hint: "input_cost_per_token",
	},
	{
		label: t("Output / 1M"),
		value: props.model.output_cost != null ? price.format(props.model.output_cost, 4, modelPriceIdentity(props.model)) : null,
		hint: "output_cost_per_token",
	},
	{ label: t("Context Window"), value: formatTokenCount(props.model.context_window), hint: "max_input_tokens" },
	{ label: t("Max Output"), value: formatTokenCount(props.model.max_output_tokens), hint: "max_output_tokens" },
]);
function currency(value: unknown) {
	const next = typeof value === "string" ? value : "";
	const modelCurrencies = { ...price.state.settings.modelCurrencies };
	for (const key of [id.value, props.model.model_name]) {
		if (next) modelCurrencies[key] = next;
		else delete modelCurrencies[key];
	}
	try {
		price.save({ ...price.state.settings, modelCurrencies });
		error.value = "";
	} catch {
		error.value = t("Could not save display settings. Check your browser’s storage permissions.");
	}
}
function date(value: string | null | undefined) {
	return value ? new Date(value).toLocaleDateString(locale.value, { month: "short", day: "numeric", year: "numeric" }) : "-";
}
</script>
<template>
	<section class="model-overview">
		<div class="model-overview-grid">
			<div v-for="item in items" :key="item.field ?? item.hint">
				<p class="model-overview-label">
					{{ item.label }}
					<UpstreamModelHint
						v-if="item.hint"
						:model="model.model_name"
						:record="model.upstream_model_info"
						:field="item.hint"
						:fields="item.hint.includes('cost') ? UPSTREAM_PRICE_FIELDS : undefined"
						:label="modelDisplayName(model)"
					/>
				</p>
				<UiTooltip :title="String(item.value || '-')"
					><div class="model-overview-value" :class="{ 'model-unset': !item.value }">
						<template v-if="item.field === 'provider' && item.value"
							><ProviderLogo :provider="model.provider" :logo="getProviderLogoAndName(model.provider).logo" /><span>{{
								item.value
							}}</span></template
						><ModelName
							v-else-if="item.field === 'model' && item.value"
							v-bind="deploymentIconProps(model)"
							:name="String(item.value)"
							:size="24"
						/><span v-else>{{ item.value || "-" }}</span>
					</div></UiTooltip
				>
			</div>
		</div>
		<div class="model-currency-setting">
			<label
				>{{ t("Display currency")
				}}<UiSelect
					:model-value="price.state.settings.modelCurrencies[id] ?? ''"
					:options="[{ value: '', label: t('System default') }, ...modelOptions(currencies)]"
					searchable
					:aria-label="t('Display currency')"
					@update:model-value="currency" /></label
			><UiAlert v-if="error" type="error" :title="error" />
		</div>
		<div class="model-audit-info">
			<span
				><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
					<path
						stroke-linecap="round"
						stroke-linejoin="round"
						stroke-width="2"
						d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
					/></svg
				>{{ t("Created At") }} {{ date(model.model_info.created_at) }}</span
			><span
				><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
					<path
						stroke-linecap="round"
						stroke-linejoin="round"
						stroke-width="2"
						d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"
					/></svg
				>{{ t("Created By") }} {{ model.model_info.created_by || "-" }}</span
			>
		</div>
	</section>
</template>
