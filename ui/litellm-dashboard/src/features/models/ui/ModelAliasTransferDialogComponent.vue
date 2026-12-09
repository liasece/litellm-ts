<script setup lang="ts">
import { computed, ref, watch } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { objectAlias } from "../logic/AliasResolutionLogic";
import type { AliasTransferCandidate } from "../logic/ModelAliasGroupingLogic";
/**
 * 把一个公开名字转移到任意其它 alias。
 *
 * 转移和合并不同：目标不必与源记录配置等价，确认后这个公开名字会直接使用目标记录的
 * 路由、hidden 与时段，因此弹窗把路由改变和可选的整组携带都说明清楚。整表计算和保存
 * 仍由父级完成，保存失败不会先改本地状态。
 */
const props = withDefaults(
	defineProps<{
		open: boolean;
		name: string;
		candidates: readonly AliasTransferCandidate[];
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
const targetHidden = computed(() => (target.value ? objectAlias(target.value.value)?.hidden === true : false));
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
		:title="'Transfer “' + name + '”'"
		:width="600"
		scroll-mode="overlay"
		@update:open="!$event && !busy && emit('close')"
	>
		<div class="model-alias-merge">
			<p>
				Move this name to another alias. The selected alias's route, hidden setting and schedule apply to this name; this is a
				deliberate route change, not an equivalence merge.
			</p>
			<label v-if="otherNames.length" class="model-alias-carry">
				<input v-model="carryAll" type="checkbox" :disabled="busy" />
				<span>
					<strong>Carry all names on this alias</strong>
					<span class="model-alias-carry__names"
						>Also move <code v-for="other in otherNames" :key="other">{{ other }}</code
						>.</span
					>
				</span>
			</label>
			<p v-if="!carryAll && willRekey && remainingNames.length" class="model-alias-merge-note">
				<strong>{{ remainingNames[0] }}</strong> will become the primary name of the source alias. The remaining names stay together
				under it.
			</p>
			<p v-if="carryAll && otherNames.length" class="model-alias-merge-note">
				The whole source record will be removed after its names are appended to the target.
			</p>
			<div class="model-alias-merge-options" role="radiogroup" aria-label="Transfer target">
				<label
					v-for="candidate in candidates"
					:key="candidate.key"
					class="model-alias-merge-option"
					:class="{ 'model-alias-merge-option--selected': selected === candidate.key }"
				>
					<input v-model="selected" type="radio" name="alias-transfer-target" :value="candidate.key" :disabled="busy" />
					<span class="model-alias-merge-option__body">
						<ModelName :model="candidate.key" :size="15" variant="strong" />
						<span v-if="candidate.publicNames.length > 1" class="model-alias-merge-option__names">
							also callable as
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
			<p v-if="!candidates.length" class="model-error">No other alias is available as a transfer target.</p>
			<p v-if="error" role="alert" class="model-error">{{ error }}</p>
			<p v-if="targetHidden" class="model-alias-merge-note">
				The selected target is hidden, so this name will also disappear from the public model list.
			</p>
			<p class="model-muted model-small">
				This changes where the name routes. The target keeps its routing configuration and gains
				{{ carryAll && otherNames.length ? "the moved names" : "the moved name" }} at the end of its name list; split the name again
				to separate it.
			</p>
			<p v-if="target" class="model-muted model-small">
				After transferring, <strong>{{ name }}</strong> will use the route configured on <strong>{{ target.key }}</strong
				>.
			</p>
		</div>
		<template #footer>
			<div class="model-alias-editor-footer">
				<UiButton appearance="tremor" size="small" :disabled="busy" @click="emit('close')">Cancel</UiButton>
				<UiButton
					appearance="tremor"
					variant="primary"
					size="small"
					:disabled="!selected || busy"
					:loading="busy"
					@click="emit('confirm', selected, carryAll && otherNames.length > 0)"
					>{{ carryAll && otherNames.length ? "Transfer all names" : "Transfer" }}</UiButton
				>
			</div>
		</template>
	</UiDialog>
</template>
