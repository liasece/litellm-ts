<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import { routerRecord, routerString, routerStrings, inputText, type RouterValues } from "../support/RouterSettingsModels";
import { routerFieldDescription, routerFieldLabel, routingStrategyDescription, routingStrategyLabel } from "../logic/RouterSettingsLabels";
const props = defineProps<{
	values: RouterValues;
	errors: Record<string, "json" | "number">;
	fields: Record<string, unknown>[];
	descriptions: Record<string, unknown>;
}>();
const inputs = defineModel<Record<string, string>>("inputs", { required: true }),
	strategy = defineModel<string | null>("strategy", { required: true }),
	filtering = defineModel<boolean>("filtering", { required: true });
const metadata = computed(() => Object.fromEntries(props.fields.map((field) => [routerString(field.field_name), field])));
const strategies = computed(() => routerStrings(metadata.value.routing_strategy?.options));
const reliability = computed(() =>
	Object.entries(props.values).filter(
		([name]) =>
			!["fallbacks", "context_window_fallbacks", "routing_strategy_args", "routing_strategy", "enable_tag_filtering"].includes(name),
	),
);
const latency = computed(() =>
	Object.entries(
		props.values.routing_strategy_args ? routerRecord(props.values.routing_strategy_args) : { ttl: 3600, lowest_latency_buffer: 0 },
	),
);
const latencyNames: Record<string, string> = {
	get ttl() {
		return t("ttl");
	},
	get lowest_latency_buffer() {
		return t("lowest_latency_buffer");
	},
};
const explanation: Record<string, string> = {
	get ttl() {
		return t("Sliding window to look back over when calculating the average latency of a deployment. Default - 1 hour (in seconds).");
	},
	get lowest_latency_buffer() {
		return t("Shuffle between deployments within this % of the lowest latency. Default - 0 (i.e. always pick lowest latency).");
	},
};
</script>
<template>
	<div class="routing-form">
		<section class="routing-section">
			<header>
				<h3>{{ t("Routing Settings") }}</h3>
				<p>{{ t("Configure how requests are routed to deployments") }}</p>
			</header>
			<div v-if="strategies.length" class="routing-strategy">
				<label>
					{{
						routerFieldLabel(
							"routing_strategy",
							routerString(metadata.routing_strategy?.ui_field_name) || t("Routing Strategy"),
						)
					}}</label
				>
				<p>{{ routerFieldDescription("routing_strategy", routerString(metadata.routing_strategy?.field_description)) }}</p>
				<UiSelect
					v-model="strategy"
					:aria-label="t('Routing Strategy')"
					size="large"
					:options="
						strategies.map((value) => ({
							value,
							label: routingStrategyLabel(value, value),
							description: routingStrategyDescription(value, routerString(descriptions[value])),
						}))
					"
					><template #value="{ option }"
						><span class="routing-strategy-option"
							><strong>{{ option.label }}</strong
							><small v-if="descriptions[option.value]">{{
								routingStrategyDescription(routerString(option.value), routerString(descriptions[option.value]))
							}}</small></span
						></template
					><template #option="{ option }"
						><span class="routing-strategy-option"
							><strong>{{ option.label }}</strong
							><small v-if="descriptions[option.value]">{{
								routingStrategyDescription(routerString(option.value), routerString(descriptions[option.value]))
							}}</small></span
						></template
					></UiSelect
				>
			</div>
			<div class="routing-tag-filter">
				<div>
					<label>{{
						routerFieldLabel(
							"enable_tag_filtering",
							routerString(metadata.enable_tag_filtering?.ui_field_name) || t("Enable Tag Filtering"),
						)
					}}</label>
					<p>
						{{
							routerFieldDescription("enable_tag_filtering", routerString(metadata.enable_tag_filtering?.field_description))
						}}&nbsp;<template v-if="metadata.enable_tag_filtering?.link">
							<a :href="routerString(metadata.enable_tag_filtering.link)" target="_blank" rel="noopener noreferrer">{{
								t("Learn more")
							}}</a></template
						>
					</p>
				</div>
				<UiSwitch v-model="filtering" appearance="tremor" :label="t('Enable Tag Filtering')" />
			</div>
		</section>

		<template v-if="strategy === 'latency-based-routing'"
			><section class="routing-section">
				<header>
					<h3>{{ t("Latency-Based Configuration") }}</h3>
					<p>{{ t("Fine-tune latency-based routing behavior") }}</p>
				</header>
				<div class="routing-grid">
					<label v-for="[name, value] in latency" :key="name"
						><span>{{ latencyNames[name] || name }}</span>
						<p>{{ explanation[name] || "" }}</p>
						<UiInput
							:model-value="inputs[name] ?? inputText(value)"
							:name="name"
							:status="errors[name] ? 'error' : undefined"
							:aria-invalid="!!errors[name]"
							:aria-describedby="errors[name] ? 'router-error-' + name : undefined"
							appearance="tremor"
							@update:model-value="inputs[name] = routerString($event)"
						/>
						<small v-if="errors[name]" class="ui-text-danger" role="alert" :id="'router-error-' + name">{{
							errors[name] === "json" ? t("Enter valid JSON.") : t("Enter a valid number.")
						}}</small></label
					>
				</div>
			</section>
		</template>
		<section v-if="reliability.length" class="routing-section">
			<header>
				<h3>{{ t("Reliability & Retries") }}</h3>
				<p>{{ t("Configure retry logic and failure handling") }}</p>
			</header>
			<div class="routing-grid">
				<label v-for="[name, value] in reliability" :key="name"
					><span>{{ routerFieldLabel(name, routerString(metadata[name]?.ui_field_name) || name) }}</span>
					<p>{{ routerFieldDescription(name, routerString(metadata[name]?.field_description)) }}</p>
					<UiInput
						:model-value="inputs[name] ?? inputText(value)"
						:name="name"
						:status="errors[name] ? 'error' : undefined"
						:aria-invalid="!!errors[name]"
						:aria-describedby="errors[name] ? 'router-error-' + name : undefined"
						appearance="tremor"
						placeholder="—"
						@update:model-value="inputs[name] = routerString($event)"
					/>
					<small v-if="errors[name]" class="ui-text-danger" role="alert" :id="'router-error-' + name">{{
						errors[name] === "json" ? t("Enter valid JSON.") : t("Enter a valid number.")
					}}</small></label
				>
			</div>
		</section>
	</div>
</template>
