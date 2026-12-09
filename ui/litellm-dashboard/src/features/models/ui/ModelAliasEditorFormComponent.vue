<script setup lang="ts">
import UiButton from "../../platform/ui/UiButton.vue";
import UiDragHandle from "../../platform/ui/UiDragHandle.vue";
import UiEntryCard from "../../platform/ui/UiEntryCard.vue";
import UiEntryRemove from "../../platform/ui/UiEntryRemove.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiSectionCard from "../../platform/ui/UiSectionCard.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiSortableList from "../../platform/ui/UiSortableList.vue";
import UiSwitchRow from "../../platform/ui/UiSwitchRow.vue";
import type { UiSelectOption } from "../../platform/ui/UiTypes";
import type { ModelAliasDraft } from "../logic/ModelAliasDraftLogic";
import type { ModelGroupAliasAllocation } from "../logic/ModelGroupAliasLogic";
import { isModelGroupAliasAllocation } from "../logic/ModelGroupAliasLogic";
/**
 * 别名表单：新建别名与「把模型转成别名」共用同一份字段与顺序语义。
 *
 * 组件只描述字段，不负责保存：谁打开弹窗，谁决定写哪张表和写完后做什么。
 */
const props = withDefaults(
	defineProps<{
		draft: ModelAliasDraft;
		targetOptions: readonly UiSelectOption[];
		disabled?: boolean;
		nameLabel?: string;
	}>(),
	{ disabled: false, nameLabel: "Alias name" },
);
const emit = defineEmits<{ "update:draft": [draft: ModelAliasDraft] }>();
/**
 * 分配规则只影响「谁来服务」，不改变候选顺序：选中的目标排到首位，
 * 其余目标仍是它失败后的同级候选。默认项保持历史行为。
 */
const allocationOptions: UiSelectOption[] = [
	{ value: "ordered", label: "Ordered (first target)" },
	{ value: "balanced", label: "Balanced per session" },
	{ value: "least-recently-used", label: "Least recently used" },
];
function setAllocation(value: unknown) {
	if (isModelGroupAliasAllocation(value)) patch({ allocation: value });
}
const allocationDescriptions: Record<ModelGroupAliasAllocation, string> = {
	ordered: "The first target serves every session; the rest take over only after a failure.",
	balanced: "New sessions take turns across targets; a session keeps the target it started on.",
	"least-recently-used": "New sessions go to the target that has served least recently, so load spreads evenly.",
};
function patch(changes: Partial<ModelAliasDraft>) {
	emit("update:draft", { ...props.draft, ...changes });
}
/** 输入框把空值报成 null，草稿里只留字符串。 */
function text(value: unknown): string {
	return typeof value === "string" ? value : value == null ? "" : String(value);
}
function setTarget(index: number, value: unknown) {
	const targets = [...props.draft.targets];
	targets[index] = typeof value === "string" ? value : "";
	patch({ targets });
}
function removeTarget(index: number) {
	patch({ targets: props.draft.targets.filter((_, position) => position !== index) });
}
function setName(index: number, value: unknown) {
	const names = [...props.draft.names];
	names[index] = text(value);
	patch({ names });
}
function removeName(index: number) {
	patch({ names: props.draft.names.filter((_, position) => position !== index) });
}
function setScheduleField(index: number, field: "start" | "end" | "model", value: unknown) {
	patch({
		schedule: props.draft.schedule.map((window, position) =>
			position === index ? { ...window, [field]: typeof value === "string" ? value : "" } : window,
		),
	});
}
function removeSchedule(index: number) {
	patch({ schedule: props.draft.schedule.filter((_, position) => position !== index) });
}
/** 目标下拉里去掉本记录的全部公开名字，避免一眼看上去就能选出一个自环。 */
function options() {
	const names: string[] = props.draft.names;
	const own = new Set<string>([props.draft.name.trim(), ...names.map((name) => name.trim())].filter(Boolean));
	return props.targetOptions.filter((option) => !own.has(String(option.value)));
}
/** 回退链候选同样排除本记录的全部公开名字：链尾接回自己会形成环。 */
function fallbackOptions() {
	return options().filter((option) => !props.draft.fallbackTargets.includes(String(option.value)));
}
function setFallbackTarget(index: number, value: unknown) {
	const targets = [...props.draft.fallbackTargets];
	targets[index] = typeof value === "string" ? value : "";
	patch({ fallbackTargets: targets });
}
function removeFallbackTarget(index: number) {
	patch({ fallbackTargets: props.draft.fallbackTargets.filter((_, position) => position !== index) });
}
</script>
<template>
	<div class="model-alias-editor">
		<label class="model-alias-name"
			>{{ nameLabel }}<UiInput :model-value="draft.name" :disabled="disabled" @update:model-value="patch({ name: text($event) })" />
		</label>
		<UiSectionCard
			title="Other names"
			description="Requests using any of these names behave exactly like the primary name: they share targets, allocation and time windows. Splitting or merging on the alias list only moves a name; it never changes routing."
		>
			<template #actions>
				<UiButton appearance="tremor" size="small" :disabled="disabled" @click="patch({ names: [...draft.names, ''] })"
					><template #icon><UiIcon name="PlusOutlined" /></template>Add name</UiButton
				>
			</template>
			<div v-if="draft.names.length" class="model-alias-names">
				<div v-for="(name, index) in draft.names" :key="index" class="model-alias-name-row">
					<UiInput
						:model-value="name"
						:disabled="disabled"
						:aria-label="'Additional alias name ' + (index + 1)"
						placeholder="Another public name"
						@update:model-value="setName(index, $event)"
					/>
					<UiEntryRemove :label="'Remove additional name ' + (index + 1)" :disabled="disabled" @click="removeName(index)" />
				</div>
			</div>
			<p v-else class="model-alias-empty-note">No other names yet — only the primary name is callable.</p>
		</UiSectionCard>
		<UiSectionCard
			title="Targets"
			description="Tried top to bottom. The first target serves normally; the rest take over only when the one above it fails. Drag a target, or use ↑/↓ on its handle, to change that order."
		>
			<template #actions>
				<UiButton appearance="tremor" size="small" :disabled="disabled" @click="patch({ targets: [...draft.targets, ''] })"
					><template #icon><UiIcon name="PlusOutlined" /></template>Add target</UiButton
				>
			</template>
			<UiSortableList
				:items="draft.targets"
				:item-key="(_target, index) => 'alias-target-' + index"
				:label="(index, total) => 'target ' + (index + 1) + ' of ' + total"
				:disabled="disabled"
				@update:items="patch({ targets: $event })"
			>
				<template #item="{ item: target, index, itemProps, itemClass, handleProps }">
					<UiEntryCard :index="index + 1" :primary="index === 0" :class="itemClass" v-bind="itemProps">
						<template #handle><UiDragHandle v-bind="handleProps" /></template>
						<template #title>{{ index === 0 ? "Primary target" : "Fallback target" }}</template>
						<UiSelect
							:model-value="target || null"
							:options="options()"
							searchable
							:aria-label="index === 0 ? 'Primary target' : 'Fallback target ' + (index + 1)"
							placeholder="Select a model or alias"
							:disabled="disabled"
							@update:model-value="setTarget(index, $event)"
						/>
						<template #actions>
							<UiEntryRemove
								:label="'Remove target ' + (index + 1)"
								:disabled="disabled || draft.targets.length === 1"
								@click="removeTarget(index)"
							/>
						</template>
					</UiEntryCard>
				</template>
			</UiSortableList>
			<template #footer>
				<UiSwitchRow
					:model-value="draft.recurse"
					:disabled="disabled"
					label="Allow the target's own fallbacks"
					description="Off keeps these targets as the final answer, so an unavailable model cannot drift to a different provider."
					@update:model-value="patch({ recurse: $event })"
				/>
				<div class="model-alias-allocation">
					<div class="model-alias-allocation__text">
						<span class="model-alias-allocation__label">Target allocation</span>
						<span class="model-alias-allocation__description">{{
							draft.targets.length < 2
								? "Add a second target to spread sessions across them."
								: allocationDescriptions[draft.allocation]
						}}</span>
					</div>
					<UiSelect
						:model-value="draft.allocation"
						:options="allocationOptions"
						:disabled="disabled || draft.targets.length < 2"
						aria-label="Target allocation"
						@update:model-value="setAllocation"
					/>
				</div>
			</template>
		</UiSectionCard>
		<UiSectionCard
			title="Fallback chain"
			description="Tried only after every target above fails. These go to router_settings.fallbacks under this alias's name, separate from the targets above."
		>
			<template #actions>
				<UiButton
					appearance="tremor"
					size="small"
					:disabled="disabled"
					@click="patch({ fallbackTargets: [...draft.fallbackTargets, ''] })"
					><template #icon><UiIcon name="PlusOutlined" /></template>Add fallback</UiButton
				>
			</template>
			<UiSortableList
				:items="draft.fallbackTargets"
				:item-key="(_target, index) => 'alias-fallback-' + index"
				:label="(index, total) => 'fallback ' + (index + 1) + ' of ' + total"
				:disabled="disabled"
				@update:items="patch({ fallbackTargets: $event })"
			>
				<template #item="{ item: target, index, itemProps, itemClass, handleProps }">
					<UiEntryCard :index="index + 1" :class="itemClass" v-bind="itemProps">
						<template #handle><UiDragHandle v-bind="handleProps" /></template>
						<template #title>Fallback target</template>
						<UiSelect
							:model-value="target || null"
							:options="fallbackOptions()"
							searchable
							:aria-label="'Fallback target ' + (index + 1)"
							placeholder="Select a model or alias"
							:disabled="disabled"
							@update:model-value="setFallbackTarget(index, $event)"
						/>
						<template #actions>
							<UiEntryRemove
								:label="'Remove fallback target ' + (index + 1)"
								:disabled="disabled"
								@click="removeFallbackTarget(index)"
							/>
						</template>
					</UiEntryCard>
				</template>
			</UiSortableList>
			<p v-if="!draft.fallbackTargets.length" class="model-alias-empty-note">
				No fallback chain — when this alias fails, the request stops here.
			</p>
			<template #footer>
				<UiSwitchRow
					:model-value="draft.fallbackRecurse"
					:disabled="disabled"
					label="Allow the fallback target's own fallbacks"
					description="Off keeps these targets as the final answer, so an unavailable model cannot drift to a different provider."
					@update:model-value="patch({ fallbackRecurse: $event })"
				/>
			</template>
		</UiSectionCard>
		<UiSectionCard
			title="Daily time windows"
			description="Start is included; end is excluded. An earlier end time continues into the next day. Windows cannot overlap."
		>
			<template #actions>
				<UiButton
					appearance="tremor"
					size="small"
					:disabled="disabled"
					@click="patch({ schedule: [...draft.schedule, { start: '', end: '', model: '' }] })"
					><template #icon><UiIcon name="PlusOutlined" /></template>Add time window</UiButton
				>
			</template>
			<label v-if="draft.schedule.length" class="model-alias-timezone"
				>Time zone<UiInput
					:model-value="draft.timezone"
					:disabled="disabled"
					placeholder="Asia/Shanghai"
					@update:model-value="patch({ timezone: text($event) })"
			/></label>
			<UiEntryCard v-for="(window, index) in draft.schedule" :key="index" :index="index + 1">
				<template #title
					><span>Window {{ index + 1 }}</span
					><span v-if="window.start && window.end" class="model-alias-window-range"
						>{{ window.start }} → {{ window.end }}</span
					></template
				>
				<template #actions>
					<UiEntryRemove :label="'Remove time window ' + (index + 1)" :disabled="disabled" @click="removeSchedule(index)" />
				</template>
				<div class="model-alias-window-fields">
					<label
						>Start<UiInput
							:model-value="window.start"
							type="time"
							:step="60"
							:aria-label="'Start time ' + (index + 1)"
							:disabled="disabled"
							@update:model-value="setScheduleField(index, 'start', $event)" /></label
					><label
						>End<UiInput
							:model-value="window.end"
							type="time"
							:step="60"
							:aria-label="'End time ' + (index + 1)"
							:disabled="disabled"
							@update:model-value="setScheduleField(index, 'end', $event)" /></label
					><label class="model-alias-window-target"
						>Target<UiSelect
							:model-value="window.model || null"
							:options="options()"
							searchable
							:aria-label="'Time window target ' + (index + 1)"
							placeholder="Select a model or alias"
							:disabled="disabled"
							@update:model-value="setScheduleField(index, 'model', $event)"
					/></label>
				</div>
			</UiEntryCard>
			<p v-if="!draft.schedule.length" class="model-alias-empty-note">No time windows yet — the primary target serves all day.</p>
		</UiSectionCard>
	</div>
</template>
