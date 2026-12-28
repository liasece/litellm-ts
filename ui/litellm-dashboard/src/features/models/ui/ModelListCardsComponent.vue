<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiHeroIcon from "../../platform/ui/UiHeroIcon.vue";
import UiCheckbox from "../../platform/ui/UiCheckbox.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import { usePriceDisplayStore } from "../../formatting/stores/PriceDisplayStore";
import ModelFamilyLabel from "../../providers/ui/ModelFamilyLabelComponent.vue";
import ModelRouteName from "./ModelRouteNameComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { deploymentIconProps, modelDisplayName, modelPriceIdentity } from "../logic/ModelDataLogic";
import { modelCostTiers, peakPricingSummary } from "../logic/ModelPriceTierLogic";
import { modelString, modelStrings, type DisplayProxyModel } from "../support/ModelModels";
import type { ModelFamilyGroup } from "../../providers/logic/ModelFamilyGrouping";
import type { ModelHealthStore } from "../stores/ModelHealthStore";
import ModelCredentialCell from "./ModelCredentialCellComponent.vue";
import ModelCooldownBadge from "./ModelCooldownBadgeComponent.vue";
import ModelHealthBadge from "./ModelHealthBadgeComponent.vue";
import UpstreamModelHint from "./UpstreamModelHintComponent.vue";
import { UPSTREAM_PRICE_FIELDS } from "../support/UpstreamModelInfoModels";
import { formatTokenCount } from "../support/UpstreamModelInfoModels";

const props = defineProps<{
	/** 已按品牌家族分组的行；卡片按组连续排布，组前有一条家族带。 */
	groups: readonly ModelFamilyGroup<DisplayProxyModel>[];
	health: ModelHealthStore;
	admin: boolean;
	userId: string;
	/** 订阅账号页的 `/ui` 前缀；订阅部署的凭据行链到对应 Provider 的账号。 */
	subscriptionsBase?: string;
	/** 对照选择与桌面表格共用同一组部署 id，切换布局时不丢选择。 */
	compareMode?: boolean;
	selectedIds?: readonly string[];
}>();
const emit = defineEmits<{
	select: [id: string];
	fallback: [model: DisplayProxyModel];
	override: [model: DisplayProxyModel];
	convert: [model: DisplayProxyModel];
	delete: [model: DisplayProxyModel];
	credential: [name: string];
	toggleCompare: [model: DisplayProxyModel];
}>();
const price = usePriceDisplayStore();
function fallbackNames(model: DisplayProxyModel): string[] {
	return modelStrings(model.model_info.fallbacks);
}
function cost(model: DisplayProxyModel, value: number | null, factor = 1): string {
	return value == null ? "-" : price.format(value * factor, 4, modelPriceIdentity(model));
}
/** 手机卡片的单价行：有峰谷定价时按档位各出一排。 */
function costTiers(model: DisplayProxyModel) {
	return modelCostTiers(model.peak_pricing ?? undefined);
}
/** 峰时窗口说明，挂在档位文字上。 */
function tierHint(model: DisplayProxyModel): string | undefined {
	const peak = model.peak_pricing;
	return peak === undefined || peak === null ? undefined : peakPricingSummary(peak);
}
function copy(value: string): void {
	void copyText(value).catch(() => undefined);
}
function select(model: DisplayProxyModel): void {
	const id = model.model_info.id;
	if (id) emit("select", id);
}
function deletable(model: DisplayProxyModel): boolean {
	return model.model_info.db_model !== false && (props.admin || model.model_info.created_by === props.userId);
}
/** 转换会改写路由配置并删除部署，按钮只在能完成这两件事时才出现。 */
function convertible(model: DisplayProxyModel): boolean {
	return props.admin && model.model_info.db_model !== false && Boolean(modelString(model.model_info.override_model_name));
}
</script>

<template>
	<ul class="model-cards">
		<template v-for="familyGroup in groups" :key="familyGroup.key">
			<li class="model-card-family">
				<ModelFamilyLabel :family="familyGroup.family" :count="familyGroup.items.length" />
			</li>
			<li v-for="model in familyGroup.items" :key="model.model_info.id ?? model.model_name" class="model-card" @click="select(model)">
				<div v-if="compareMode" class="model-card__compare" @click.stop>
					<UiCheckbox
						:model-value="selectedIds?.includes(String(model.model_info.id ?? model.model_name))"
						:label="t('Add to comparison') + ': ' + modelDisplayName(model)"
						@update:model-value="emit('toggleCompare', model)"
					/>
					<span>{{ t("Compare") }}</span>
				</div>
				<div class="model-card__head">
					<div class="model-card__name">
						<ModelName
							v-bind="deploymentIconProps(model)"
							:name="modelDisplayName(model)"
							:size="20"
							variant="strong"
							class="model-card__title"
						/>
						<ModelName
							v-if="model.litellm_model_name"
							class="model-card__upstream"
							:model="model.litellm_model_name"
							:provider="model.provider"
							:size="14"
							:truncate="true"
						/>
					</div>
					<div class="model-card__tools">
						<button
							type="button"
							class="model-card__icon"
							:aria-label="t('Copy model name')"
							:title="t('Copy model name')"
							@click.stop="copy(modelDisplayName(model))"
						>
							<UiIcon name="CopyOutlined" :size="14" />
						</button>
						<UiTooltip
							:title="
								model.model_info.db_model === false
									? t('Config model cannot be deleted on the dashboard. Please delete it from the config file.')
									: t('Delete model')
							"
							><button
								type="button"
								class="model-card__icon model-card__icon--danger"
								:disabled="!deletable(model)"
								:aria-label="t('Delete') + ' ' + model.model_name"
								@click.stop="emit('delete', model)"
							>
								<UiHeroIcon name="TrashIcon" :size="18" /></button
						></UiTooltip>
					</div>
				</div>
				<dl class="model-card__facts">
					<div class="model-card__fact">
						<dt>{{ t("Health") }}</dt>
						<dd>
							<ModelHealthBadge
								:model-id="modelString(model.model_info.id)"
								:status="health.state.statuses[modelString(model.model_info.id)]"
								@check="health.one(modelString(model.model_info.id))"
							/>
						</dd>
					</div>
					<div v-if="model.cooldown" class="model-card__fact">
						<dt>{{ t("Cooldown") }}</dt>
						<dd><ModelCooldownBadge :cooldown="model.cooldown" /></dd>
					</div>
					<div class="model-card__fact">
						<dt>{{ t("Costs") }}</dt>
						<dd class="model-card__cost" :class="{ 'model-card__cost--tiered': costTiers(model).length > 1 }">
							<div v-for="tier in costTiers(model)" :key="tier.key" class="model-card__cost-row" :data-tier="tier.key">
								<span v-if="tier.label" class="model-card__cost-tier" :title="tierHint(model)">{{ tier.label }}</span>
								<span
									>{{ t("In") }} {{ cost(model, model.input_cost, tier.multiplier)
									}}<UpstreamModelHint
										v-if="tier.key === 'base'"
										:model="model.model_name"
										:record="model.upstream_model_info"
										field="input_cost_per_token"
										:fields="UPSTREAM_PRICE_FIELDS"
										:label="modelDisplayName(model)"
								/></span>
								<span
									>{{ t("Out") }} {{ cost(model, model.output_cost, tier.multiplier)
									}}<UpstreamModelHint
										v-if="tier.key === 'base'"
										:model="model.model_name"
										:record="model.upstream_model_info"
										field="output_cost_per_token"
										:fields="UPSTREAM_PRICE_FIELDS"
										:label="modelDisplayName(model)"
								/></span>
								<span v-if="model.cache_read_input_cost != null"
									>{{ t("Cache read") }} {{ cost(model, model.cache_read_input_cost, tier.multiplier)
									}}<UpstreamModelHint
										v-if="tier.key === 'base'"
										:model="model.model_name"
										:record="model.upstream_model_info"
										field="cache_read_input_token_cost"
										:fields="UPSTREAM_PRICE_FIELDS"
										:label="modelDisplayName(model)"
								/></span>
							</div>
						</dd>
					</div>
					<div class="model-card__fact">
						<dt>{{ t("Limits") }}</dt>
						<dd class="model-card__cost">
							<span
								>{{ t("Ctx") }} {{ formatTokenCount(model.context_window)
								}}<UpstreamModelHint
									:model="model.model_name"
									:record="model.upstream_model_info"
									field="max_input_tokens"
									:label="modelDisplayName(model)"
							/></span>
							<span
								>{{ t("Out") }} {{ formatTokenCount(model.max_output_tokens)
								}}<UpstreamModelHint
									:model="model.model_name"
									:record="model.upstream_model_info"
									field="max_output_tokens"
									:label="modelDisplayName(model)"
							/></span>
						</dd>
					</div>
					<div v-if="model.model_info.access_groups?.length" class="model-card__fact">
						<dt>{{ t("Access") }}</dt>
						<dd class="model-access-badges">
							<span v-for="group in model.model_info.access_groups" :key="group" class="model-badge model-badge--blue">{{
								group
							}}</span>
						</dd>
					</div>
					<div class="model-card__fact">
						<dt>{{ t("Fallback") }}</dt>
						<dd class="model-card__inline">
							<span v-if="fallbackNames(model).length" class="model-fallback-list">
								<ModelRouteName
									v-for="fallback in fallbackNames(model)"
									:key="fallback"
									class="model-fallback-name"
									:model="fallback"
								/>
							</span>
							<span v-else class="model-muted">-</span>
							<button
								v-if="admin"
								type="button"
								class="model-card__icon model-card__icon--sm"
								:aria-label="t('Edit fallbacks for') + ' ' + model.model_name"
								@click.stop="emit('fallback', model)"
							>
								<UiIcon name="EditOutlined" :size="14" />
							</button>
						</dd>
					</div>
					<div class="model-card__fact">
						<dt>{{ t("Override") }}</dt>
						<dd class="model-card__inline">
							<ModelRouteName
								v-if="model.model_info.override_model_name"
								class="model-fallback-name"
								:model="model.model_info.override_model_name"
							/>
							<span v-else class="model-muted">-</span>
							<button
								v-if="admin"
								type="button"
								class="model-card__icon model-card__icon--sm"
								:aria-label="t('Edit override for') + ' ' + model.model_name"
								@click.stop="emit('override', model)"
							>
								<UiIcon name="EditOutlined" :size="14" />
							</button>
							<UiTooltip v-if="convertible(model)" :title="t('Convert this model into an alias with the same target')"
								><button
									type="button"
									class="model-card__icon model-card__icon--sm"
									:aria-label="t('Convert') + ' ' + model.model_name + ' ' + t('to an alias')"
									@click.stop="emit('convert', model)"
								>
									<UiIcon name="SwapOutlined" :size="14" /></button
							></UiTooltip>
						</dd>
					</div>
					<div class="model-card__fact">
						<dt>{{ t("Credential") }}</dt>
						<dd class="model-card__inline">
							<ModelCredentialCell
								:model="model"
								:subscriptions-base="subscriptionsBase"
								:icon-size="12"
								@credential="emit('credential', $event)"
							/>
						</dd>
					</div>
				</dl>
			</li>
		</template>
	</ul>
</template>
