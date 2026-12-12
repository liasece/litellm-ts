<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref, watch } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import type { AliasMergeCandidate } from "../logic/ModelAliasGroupingLogic";
/**
 * 把一个公开名字并入另一条 alias。
 *
 * 候选可能是配置等价的记录，也可能是直接相连的上游或下游 alias：后两种合并都会
 * 去掉中间这一跳。反向候选保留目标的主名字，但用当前记录的路由替换目标原来的值，
 * 否则目标会指向已经成为自己附加名字的键。弹窗只负责选目标和说明影响，真正的整表
 * 计算与保存由父级完成；这样合并失败时本地状态不会先被改掉，用户仍能看到原来的分组。
 */
const props = withDefaults(
	defineProps<{
		open: boolean;
		name: string;
		candidates: readonly AliasMergeCandidate[];
		sourceNames: readonly string[];
		remainingNames: readonly string[];
		willRekey?: boolean;
		busy?: boolean;
		error?: string;
	}>(),
	{ sourceNames: () => [], willRekey: false, busy: false, error: "" },
);
const emit = defineEmits<{ close: []; confirm: [targetKey: string, carryAllNames: boolean] }>();
const selected = ref("");
const carryAll = ref(false);
const otherNames = computed(() => props.sourceNames.filter((candidate) => candidate !== props.name));
const target = computed(() => props.candidates.find((candidate) => candidate.key === selected.value));
watch(
	() => [props.open, props.candidates, props.sourceNames] as const,
	() => {
		if (props.open) {
			selected.value = props.candidates[0]?.key ?? "";
			carryAll.value = false;
		}
	},
	{ immediate: true },
);
</script>
<template>
	<UiDialog
		:open="open"
		:title="t('Merge “') + name + '”'"
		:width="600"
		scroll-mode="overlay"
		@update:open="!$event && !busy && emit('close')"
	>
		<div class="model-alias-merge">
			<p>
				{{
					t(
						"Choose an alias with the same effective route. A directly connected alias in either direction also qualifies; merging removes that extra hop.",
					)
				}}
				<template v-if="carryAll && otherNames.length">{{ t("All names on this alias will move together.") }}</template
				><template v-else
					>{{ t("Only") }} <strong>{{ name }}</strong>
					{{ t("moves; every other name on its current record stays where it is.") }}</template
				>
			</p>
			<label v-if="otherNames.length" class="model-alias-carry">
				<input v-model="carryAll" type="checkbox" :disabled="busy" />
				<span>
					<strong>{{ t("Carry all names on this alias") }}</strong>
					<span class="model-alias-carry__names"
						>{{ t("Also move") }} <code v-for="other in otherNames" :key="other">{{ other }}</code
						>.</span
					>
				</span>
			</label>
			<p v-if="!carryAll && willRekey && remainingNames.length" class="model-alias-merge-note">
				<strong>{{ remainingNames[0] }}</strong>
				{{ t("will become the primary name of the source alias. The remaining names stay together under it.") }}
			</p>
			<p v-if="carryAll && otherNames.length" class="model-alias-merge-note">
				{{ t("The whole source record will be removed after its names are appended to the target.") }}
			</p>
			<div class="model-alias-merge-options" role="radiogroup" :aria-label="t('Merge target')">
				<label
					v-for="candidate in candidates"
					:key="candidate.key"
					class="model-alias-merge-option"
					:class="{ 'model-alias-merge-option--selected': selected === candidate.key }"
				>
					<input v-model="selected" type="radio" name="alias-merge-target" :value="candidate.key" :disabled="busy" />
					<span class="model-alias-merge-option__body">
						<ModelName :model="candidate.key" :size="15" variant="strong" />
						<span v-if="candidate.redirect" class="model-alias-merge-option__names">
							{{ t("Direct forward target; merging removes the extra hop.") }}
						</span>
						<span v-else-if="candidate.reverse" class="model-alias-merge-option__names">
							{{
								t(
									"Direct reverse target; merging replaces the target's route with this alias's route and removes the extra hop.",
								)
							}}
						</span>
						<span v-if="candidate.publicNames.length > 1" class="model-alias-merge-option__names">
							{{ t("also callable as") }}
							<ModelName
								v-for="other in candidate.publicNames.slice(1)"
								:key="other"
								class="model-alias-target"
								:model="other"
								:size="13"
								variant="code"
								><code>{{ other }}</code></ModelName
							>
						</span>
					</span>
				</label>
			</div>
			<p v-if="!candidates.length" class="model-error">
				{{ t("No alias currently has an equivalent route or is a safe direct link in either direction.") }}
			</p>
			<p v-if="error" role="alert" class="model-error">{{ error }}</p>
			<p v-if="!target?.reverse" class="model-muted model-small">
				{{ t("The target keeps its routing configuration and gains") }}
				{{ carryAll && otherNames.length ? t("these names") : t("this name") }} {{ t("at the end of its name list.") }}
			</p>
			<p v-else class="model-muted model-small">
				{{
					t(
						"The selected alias forwards to this alias today. Merging keeps this alias as the primary name, replaces its route with the selected alias's route, and appends",
					)
				}}
				{{ carryAll && otherNames.length ? t("these names") : t("the selected name") }}
				{{ t("to the end of this alias's name list.") }}
			</p>
			<p class="model-muted model-small">
				{{ t("This action cannot be undone from the list; split the name again to separate it.") }}
			</p>
			<p v-if="target?.redirect" class="model-alias-merge-note">
				{{
					t(
						"This name forwards to the selected target today. After merging, it becomes one of that alias's names, so the extra hop disappears and the selected target's route applies directly.",
					)
				}}
			</p>
			<p v-if="target?.reverse" class="model-alias-merge-note">
				{{
					t(
						"The selected target forwards to this alias today. After merging, the selected target keeps its primary name, adopts this alias's route, and this alias becomes one of its names, so the extra hop disappears.",
					)
				}}
			</p>
			<p v-if="target" class="model-muted model-small">
				{{ t("After merging,") }} <strong>{{ name }}</strong> {{ t("and") }} <strong>{{ target.key }}</strong>
				{{ t("will both use") }} {{ target.reverse ? t("this alias's targets") : t("the selected target's targets") }}.
			</p>
		</div>
		<template #footer>
			<div class="model-alias-editor-footer">
				<UiButton appearance="tremor" size="small" :disabled="busy" @click="emit('close')">{{ t("Cancel") }}</UiButton>
				<UiButton
					appearance="tremor"
					variant="primary"
					size="small"
					:disabled="!selected || busy"
					:loading="busy"
					@click="emit('confirm', selected, carryAll && otherNames.length > 0)"
					>{{ carryAll && otherNames.length ? t("Merge all names") : t("Merge") }}</UiButton
				>
			</div>
		</template>
	</UiDialog>
</template>
