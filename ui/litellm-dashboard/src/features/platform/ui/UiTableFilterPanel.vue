<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import type { UiTableActiveFilter, UiTableFilterChoice, UiTableFilterField, UiTableFilterMatch } from "./UiTableFilterModels";
import { defaultFilterMatch } from "./UiTableFilterModels";
import { createRemoteFilterChoices } from "./UiRemoteFilterChoices";
import ModelName from "../../providers/ui/ModelNameComponent.vue";

/** 面板内的一个待提交值；多选字段可以有多项，文本字段最多一项。 */
interface FilterSelection {
	value: string;
	text: string;
	/** 候选值是模型时携带图标来源；提交后成为筛选标签上的模型图标。 */
	iconModel?: string;
}

interface FilterDraft {
	selections: FilterSelection[];
	match: UiTableFilterMatch;
}

const props = defineProps<{
	label: string;
	fields: readonly UiTableFilterField[];
	active: readonly UiTableActiveFilter[];
}>();
const emit = defineEmits<{ commit: [entries: UiTableActiveFilter[]]; cancel: [] }>();

const root = ref<HTMLElement>();
const drafts = reactive<Record<string, FilterDraft>>({});
const queries = reactive<Record<string, string>>({});
const remotes: Record<string, ReturnType<typeof createRemoteFilterChoices>> = {};

/** 同一字段多选时每个值是一条独立条件；文本字段没有候选列表，因此恒为单值。 */
function multiple(field: UiTableFilterField): boolean {
	return field.control.kind !== "text" && field.control.multiple === true;
}

function selectionOf(field: UiTableFilterField, value: string): FilterSelection | undefined {
	return drafts[field.key]?.selections.find((selection) => selection.value === value);
}

for (const field of props.fields) {
	const selected = props.active.filter((filter) => filter.key === field.key && filter.value);
	drafts[field.key] = {
		selections: selected.map((filter) => ({ value: filter.value, text: filter.text || filter.value, iconModel: filter.iconModel })),
		match: selected[0]?.match ?? defaultFilterMatch(field),
	};
	queries[field.key] = "";
	const control = field.control;
	if (control.kind === "remote") remotes[field.key] = createRemoteFilterChoices(control);
}

const hasFilters = computed(() =>
	props.fields.some((field) => {
		const draft = drafts[field.key];
		return draft ? draft.selections.some((selection) => selection.value.trim()) : false;
	}),
);

/**
 * 条件字段是否可见：依赖字段的当前草稿取值落在 visibleWhen.values 内才显示。
 * 用草稿（而非已提交值）判断，点选依赖项后面板内的条件字段即时出现/消失。
 */
function fieldVisible(field: UiTableFilterField): boolean {
	const gate = field.visibleWhen;
	if (!gate) return true;
	const dep = drafts[gate.key];
	if (!dep) return false;
	return dep.selections.some((selection) => gate.values.includes(selection.value));
}

const visibleFields = computed(() => props.fields.filter((field) => fieldVisible(field)));

/** 枚举和远程筛选需要搜索框；选项很少的枚举直接列出，减少一次交互。 */
function showSearchInput(field: UiTableFilterField): boolean {
	const control = field.control;
	return control.kind === "remote" || (control.kind === "select" && Boolean(control.searchable || control.options.length > 8));
}

/** 本地枚举按输入过滤，远程结果已由调用方过滤。 */
function visibleChoices(field: UiTableFilterField): readonly UiTableFilterChoice[] {
	const control = field.control;
	const list = control.kind === "select" ? [...control.options] : [...(remotes[field.key]?.state.options ?? [])];
	// 已选项跨搜索保留；服务端分页返回同一个 ID 时使用完整的候选信息。
	const found = new Set(list.map((choice) => choice.value));
	const missing = drafts[field.key].selections.filter((selection) => !found.has(selection.value));
	list.unshift(...missing.map((selection) => ({ value: selection.value, label: selection.text, iconModel: selection.iconModel })));
	const query = (queries[field.key] ?? "").trim().toLocaleLowerCase();
	if (!query || field.control.kind === "remote") return list;
	return list.filter((choice) => choice.label.toLocaleLowerCase().includes(query) || choice.value.toLocaleLowerCase().includes(query));
}

/** 允许把当前输入当作自定义枚举值提交。 */
function canCreate(field: UiTableFilterField): boolean {
	const control = field.control;
	if (control.kind !== "select" || !control.creatable) return false;
	const query = (queries[field.key] ?? "").trim();
	if (!query) return false;
	return !control.options.some(
		(choice) =>
			choice.value.toLocaleLowerCase() === query.toLocaleLowerCase() ||
			choice.label.toLocaleLowerCase() === query.toLocaleLowerCase(),
	);
}

/**
 * 点击候选项。
 *
 * 多选字段是勾选语义：再次点击取消该项，其余选择与搜索词都保持不变，用户可以边搜边选。
 * 单选字段沿用「点已选项即清除、点其它项即替换」，并把搜索词一起清掉。
 * 无论单选还是多选，点击即提交（列表随之刷新），面板不收起，便于继续勾选或设置同面板的其它字段。
 */
function choose(field: UiTableFilterField, choice: UiTableFilterChoice): void {
	const draft = drafts[field.key];
	const existing = draft.selections.findIndex((selection) => selection.value === choice.value);
	if (multiple(field)) {
		if (existing >= 0) draft.selections.splice(existing, 1);
		else draft.selections.push({ value: choice.value, text: choice.label, iconModel: choice.iconModel });
		commit();
		return;
	}
	draft.selections = existing >= 0 ? [] : [{ value: choice.value, text: choice.label, iconModel: choice.iconModel }];
	resetQuery(field);
	commit();
}

function useCustom(field: UiTableFilterField): void {
	const query = (queries[field.key] ?? "").trim();
	if (!query) return;
	const draft = drafts[field.key];
	const selection: FilterSelection = { value: query, text: query };
	if (multiple(field)) {
		if (!draft.selections.some((current) => current.value === query)) draft.selections.push(selection);
		queries[field.key] = "";
		commit();
		return;
	}
	draft.selections = [selection];
	queries[field.key] = "";
	commit();
}

function onTextInput(field: UiTableFilterField, event: Event): void {
	const value = (event.target as HTMLInputElement).value;
	drafts[field.key].selections = value ? [{ value, text: value }] : [];
}

/** 文本字段的输入框直接编辑唯一值。 */
function textValue(field: UiTableFilterField): string {
	return drafts[field.key]?.selections[0]?.value ?? "";
}

function resetQuery(field: UiTableFilterField) {
	if (!queries[field.key]) return;
	queries[field.key] = "";
	remotes[field.key]?.search("");
}
function onQueryInput(field: UiTableFilterField, event: Event): void {
	const term = (event.target as HTMLInputElement).value;
	queries[field.key] = term;
	remotes[field.key]?.search(term);
}

function loadMore(field: UiTableFilterField, event: Event) {
	const remote = remotes[field.key];
	if (!remote?.state.hasMore || remote.state.loading || remote.state.failed) return;
	const target = event.currentTarget as HTMLElement;
	if (target.scrollTop + target.clientHeight >= target.scrollHeight - 80) void remote.load();
}

/** 提交面板内所有字段；空值由调用方解释为清除该字段。 */
function submitField(event: KeyboardEvent) {
	if (event.isComposing) return;
	event.preventDefault();
	commit();
}

/**
 * 提交面板内所有字段：每个已选值各占一条条件，空字段发一条空值让调用方清除它。
 * 单选字段因此和改造前一样只产生一条；多选字段由列表按同字段「任一命中」处理。
 */
function commit(): void {
	const entries: UiTableActiveFilter[] = [];
	for (const field of props.fields) {
		const draft = drafts[field.key];
		// 被条件隐藏字段（如非失败状态下的错误码）不应带着旧值提交；发空值把它清掉。
		if (!fieldVisible(field)) {
			draft.selections = [];
			resetQuery(field);
			entries.push({ key: field.key, label: field.label, value: "", text: "", match: draft.match });
			continue;
		}
		const selections = draft.selections.filter((selection) => selection.value.trim());
		if (!selections.length) {
			entries.push({ key: field.key, label: field.label, value: "", text: "", match: draft.match });
			continue;
		}
		for (const selection of selections) {
			// 选择项来自服务端，空白也可能是精确标识的一部分。手输内容仍在录入时去除空白。
			const value = field.control.kind === "select" ? selection.value : selection.value.trim();
			entries.push({
				key: field.key,
				label: field.label,
				value,
				text: selection.text.trim() || value,
				match: draft.match,
				...(selection.iconModel ? { iconModel: selection.iconModel } : {}),
			});
		}
	}
	emit("commit", entries);
}

function clear(): void {
	for (const field of props.fields) {
		drafts[field.key].selections = [];
		resetQuery(field);
	}
	commit();
}

onMounted(() => {
	void nextTick(() => {
		const input = root.value?.querySelector<HTMLInputElement>("input");
		(input ?? root.value)?.focus();
	});
	for (const field of props.fields) {
		const control = field.control;
		if (control.kind === "remote" && !control.initialOptions?.length) void remotes[field.key].load();
	}
});

onBeforeUnmount(() => {
	for (const remote of Object.values(remotes)) remote.dispose();
});
</script>

<template>
	<form ref="root" class="ui-filter-panel" role="group" :aria-label="label + ' ' + t('filters')" tabindex="-1" @submit.prevent="commit">
		<div
			v-for="field in visibleFields"
			:key="field.key"
			class="ui-filter-field"
			:class="{ 'ui-filter-field--options': field.control.kind !== 'text' }"
		>
			<span class="ui-filter-field__label">{{ field.label }}</span>
			<template v-if="field.control.kind === 'text'">
				<input
					class="ui-filter-field__input"
					type="search"
					autocomplete="off"
					:value="textValue(field)"
					:placeholder="field.control.placeholder ?? t('Filter value')"
					:aria-label="field.label"
					@input="onTextInput(field, $event)"
					@keydown.enter="submitField"
				/>
				<div class="ui-filter-match" role="group" :aria-label="field.label + ' ' + t('match mode')">
					<button
						type="button"
						:class="{ 'is-active': drafts[field.key].match === 'fuzzy' }"
						:aria-pressed="drafts[field.key].match === 'fuzzy'"
						@click="drafts[field.key].match = 'fuzzy'"
					>
						{{ t("Contains") }}
					</button>
					<button
						type="button"
						:class="{ 'is-active': drafts[field.key].match === 'exact' }"
						:aria-pressed="drafts[field.key].match === 'exact'"
						@click="drafts[field.key].match = 'exact'"
					>
						{{ t("Equals") }}
					</button>
				</div>
			</template>
			<template v-else>
				<input
					v-if="showSearchInput(field)"
					class="ui-filter-field__input"
					type="search"
					autocomplete="off"
					:value="queries[field.key]"
					:placeholder="field.control.kind === 'remote' ? (field.control.placeholder ?? t('Search…')) : t('Search options…')"
					:aria-label="field.label + ' ' + t('search')"
					@input="onQueryInput(field, $event)"
					@keydown.enter="submitField"
				/>
				<div
					class="ui-filter-options"
					role="listbox"
					@scroll.passive="loadMore(field, $event)"
					:aria-label="field.label + ' ' + t('options')"
					:aria-multiselectable="multiple(field) || undefined"
				>
					<button
						v-for="choice in visibleChoices(field)"
						:key="choice.value"
						type="button"
						role="option"
						class="ui-filter-option"
						:title="choice.label"
						:class="{ 'is-selected': Boolean(selectionOf(field, choice.value)) }"
						:aria-selected="Boolean(selectionOf(field, choice.value))"
						@click="choose(field, choice)"
					>
						<span class="ui-filter-option__main">
							<span class="ui-filter-option__label">
								<ModelName
									v-if="choice.iconModel"
									:model="choice.iconModel"
									:name="choice.label"
									:size="14"
									:truncate="true"
								/><template v-else>{{ choice.label }}</template>
							</span>
							<span v-if="choice.description" class="ui-filter-option__description">{{ choice.description }}</span>
						</span>
						<span v-if="selectionOf(field, choice.value)" class="ui-filter-option__check" aria-hidden="true">✓</span>
					</button>
					<button
						v-if="canCreate(field)"
						type="button"
						class="ui-filter-option ui-filter-option--create"
						@click="useCustom(field)"
					>
						{{ t("Use “") }}{{ queries[field.key].trim() }}”
					</button>
					<div v-if="remotes[field.key]?.state.loading" class="ui-filter-options__state">{{ t("Searching…") }}</div>
					<div v-else-if="remotes[field.key]?.state.failed" role="alert" class="ui-filter-options__state">
						{{ t("Could not load options. Try again.") }}
						<button type="button" class="ui-link" @click="remotes[field.key].load()">{{ t("Retry") }}</button>
					</div>
					<button v-else-if="remotes[field.key]?.state.hasMore" class="ui-link" type="button" @click="remotes[field.key].load()">
						{{ t("Load more") }}
					</button>
					<div v-else-if="!visibleChoices(field).length && !canCreate(field)" class="ui-filter-options__state">
						{{ t("No matches") }}
					</div>
				</div>
			</template>
		</div>
		<div class="ui-filter-panel__actions">
			<button type="button" class="ui-filter-panel__clear" :disabled="!active.length && !hasFilters" @click="clear">
				{{ t("Clear") }}
			</button>
		</div>
	</form>
</template>
