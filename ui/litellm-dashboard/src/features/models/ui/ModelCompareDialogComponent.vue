<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiDialog from "../../platform/ui/UiDialog.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { deploymentIconProps, modelDisplayName } from "../logic/ModelDataLogic";
import { formatTokenCount } from "../support/UpstreamModelInfoModels";
import { modelString, modelStrings, type DisplayProxyModel } from "../support/ModelModels";
import type { ModelHealthStore } from "../stores/ModelHealthStore";
import ModelCooldownBadge from "./ModelCooldownBadgeComponent.vue";
import ModelCostCell from "./ModelCostCellComponent.vue";
import ModelCredentialCell from "./ModelCredentialCellComponent.vue";
import ModelHealthBadge from "./ModelHealthBadgeComponent.vue";

const props = defineProps<{
	open: boolean;
	models: readonly DisplayProxyModel[];
	health: ModelHealthStore;
	subscriptionsBase?: string;
}>();
const emit = defineEmits<{ close: []; credential: [name: string] }>();
function fallback(model: DisplayProxyModel): string {
	const names = modelStrings(model.model_info.fallbacks);
	return names.length ? names.join(", ") : "-";
}
function healthStatus(model: DisplayProxyModel) {
	return props.health.state.statuses[modelString(model.model_info.id)];
}
function limits(model: DisplayProxyModel): string {
	return t("Ctx:") + " " + formatTokenCount(model.context_window) + " · " + t("Out:") + " " + formatTokenCount(model.max_output_tokens);
}
</script>

<template>
	<UiDialog
		:open="open"
		:title="t('Compare deployments')"
		:width="960"
		scroll-mode="overlay"
		:show-footer="false"
		@update:open="emit('close')"
	>
		<div class="model-compare-scroll">
			<table class="model-compare-table">
				<thead>
					<tr>
						<th scope="col" class="model-compare-table__label">{{ t("Deployment") }}</th>
						<th v-for="model in models" :key="modelString(model.model_info.id)" scope="col">
							<div class="model-compare-table__model">
								<ModelName
									v-bind="deploymentIconProps(model)"
									:name="modelDisplayName(model)"
									:size="20"
									:truncate="true"
								/>
								<ModelName
									v-if="model.litellm_model_name"
									class="model-secondary-name"
									:model="model.litellm_model_name"
									:provider="model.provider"
									:size="12"
									:truncate="true"
								/>
							</div>
						</th>
					</tr>
				</thead>
				<tbody>
					<tr>
						<th scope="row">{{ t("Model ID") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">
							<span class="model-compare-table__mono">{{ model.model_info.id }}</span>
						</td>
					</tr>
					<tr>
						<th scope="row">{{ t("Health Status") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">
							<ModelHealthBadge
								:model-id="modelString(model.model_info.id)"
								:status="healthStatus(model)"
								@check="health.one(modelString(model.model_info.id))"
							/>
						</td>
					</tr>
					<tr>
						<th scope="row">{{ t("Cooldown") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">
							<ModelCooldownBadge v-if="model.cooldown" :cooldown="model.cooldown" readonly />
							<span v-else class="model-muted">-</span>
						</td>
					</tr>
					<tr>
						<th scope="row">{{ t("Costs") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">
							<ModelCostCell :model="model" />
						</td>
					</tr>
					<tr>
						<th scope="row">{{ t("Limits") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">{{ limits(model) }}</td>
					</tr>
					<tr>
						<th scope="row">{{ t("Fallback") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">{{ fallback(model) }}</td>
					</tr>
					<tr>
						<th scope="row">{{ t("Model Override") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">
							{{ model.model_info.override_model_name || "-" }}
						</td>
					</tr>
					<tr>
						<th scope="row">{{ t("Credentials") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">
							<ModelCredentialCell
								:model="model"
								:subscriptions-base="subscriptionsBase"
								:icon-size="12"
								@credential="emit('credential', $event)"
							/>
						</td>
					</tr>
					<tr>
						<th scope="row">{{ t("Access Group") }}</th>
						<td v-for="model in models" :key="modelString(model.model_info.id)">
							<div v-if="model.model_info.access_groups?.length" class="model-access-badges">
								<span v-for="group in model.model_info.access_groups" :key="group" class="model-badge model-badge--blue">{{
									group
								}}</span>
							</div>
							<span v-else class="model-muted">-</span>
						</td>
					</tr>
				</tbody>
			</table>
		</div>
	</UiDialog>
</template>
