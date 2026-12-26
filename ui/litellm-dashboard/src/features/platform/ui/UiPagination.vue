<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiLucideIcon from "./UiLucideIcon.vue";
import { computed } from "vue";

const props = withDefaults(
	defineProps<{
		modelValue: number;
		total?: number;
		/** 游标模式下 modelValue 是已遍历的页数，直访游标链接时无法推断绝对页码。 */
		cursor?: { hasPrevious: boolean; hasNext: boolean; unknownPage?: boolean };
		pageSize?: number;
		showSizeChanger?: boolean;
		pageSizeOptions?: readonly number[];
		showTotal?: boolean;
		compact?: boolean;
		dense?: boolean;
		loading?: boolean;
		pageCount?: number;
		disabled?: boolean;
	}>(),
	{ total: 0, cursor: undefined, pageCount: undefined, pageSize: 10, pageSizeOptions: () => [10, 20, 50, 100] },
);
const emit = defineEmits<{
	"update:modelValue": [page: number];
	"update:pageSize": [size: number];
	change: [page: number, size: number];
	previous: [];
	next: [];
	first: [];
}>();
const cursor = computed(() => (props.compact ? props.cursor : undefined));
const unknownPage = computed(() => cursor.value?.unknownPage || (cursor.value?.hasPrevious && props.modelValue === 1));
const pages = computed(() => Math.max(1, props.pageCount ?? Math.ceil(props.total / props.pageSize)));
const showControls = computed(() =>
	cursor.value ? cursor.value.hasPrevious || cursor.value.hasNext : !props.compact || pages.value > 1 || props.modelValue > 1,
);
const from = computed(() => (props.total ? Math.min((props.modelValue - 1) * props.pageSize + 1, props.total) : 0));
const to = computed(() => Math.min(props.modelValue * props.pageSize, props.total));
const items = computed(() => {
	if (pages.value <= 7) return Array.from({ length: pages.value }, (_, index) => index + 1);
	const visible: (number | string)[] = [1];
	const start = Math.max(2, Math.min(props.modelValue - 2, pages.value - 4));
	const end = Math.min(pages.value - 1, Math.max(props.modelValue + 2, 5));
	if (start > 2) visible.push("previous");
	for (let page = start; page <= end; page++) visible.push(page);
	if (end < pages.value - 1) visible.push("next");
	visible.push(pages.value);
	return visible;
});
function change(page: number) {
	if (props.disabled || props.loading) return;
	const next = Math.max(1, Math.min(page, pages.value));
	emit("update:modelValue", next);
	emit("change", next, props.pageSize);
}
function resize(event: Event) {
	const size = Number((event.target as HTMLSelectElement).value);
	const page = props.compact ? 1 : Math.min(props.modelValue, Math.max(1, Math.ceil(props.total / size)));
	emit("update:pageSize", size);
	if (cursor.value) return;
	emit("update:modelValue", page);
	emit("change", page, size);
}
</script>

<template>
	<nav
		v-if="!compact || loading || total || showSizeChanger || modelValue > 1 || cursor"
		class="ui-pagination"
		:class="{ 'ui-pagination--compact': compact, 'ui-pagination--dense': dense }"
		:aria-label="t('Pagination')"
	>
		<span v-if="showTotal && (!compact || total || loading || cursor)" class="ui-pagination__total" role="status">
			<slot name="total" :total="total" :from="from" :to="to">
				{{ loading ? t("Loading...") : total ? t("{from}–{to} of {total} items", { from, to, total }) : t("No results") }}
			</slot>
		</span>
		<template v-if="showControls">
			<button
				v-if="cursor?.hasPrevious && (unknownPage || modelValue > 2)"
				type="button"
				class="ui-pagination__item"
				:disabled="disabled || loading"
				@click="emit('first')"
			>
				{{ t("First page") }}
			</button>
			<button
				v-if="!cursor?.hasPrevious || modelValue > 1"
				type="button"
				class="ui-pagination__item"
				:aria-label="t('Previous page')"
				:disabled="disabled || loading || (cursor ? !cursor.hasPrevious : modelValue <= 1)"
				@click="cursor ? emit('previous') : change(modelValue - 1)"
			>
				<UiLucideIcon name="ArrowLeft" :size="15" />
			</button>
			<template v-if="cursor"
				><span v-if="!unknownPage" class="ui-pagination__count">{{ t("Page {page}", { page: modelValue }) }}</span></template
			>
			<span v-else-if="compact" class="ui-pagination__count">{{ t("Page {page} of {pages}", { page: modelValue, pages }) }}</span>
			<template v-else
				><template v-for="item in items" :key="item"
					><button
						v-if="typeof item === 'number'"
						type="button"
						class="ui-pagination__item"
						:class="{ 'ui-pagination__item--active': item === modelValue }"
						:disabled="disabled || loading"
						:aria-label="t('Page {page}', { page: item })"
						:aria-current="item === modelValue ? 'page' : undefined"
						@click="change(item)"
					>
						{{ item }}</button
					><button
						v-else
						type="button"
						class="ui-pagination__item ui-pagination__jump"
						:disabled="disabled || loading"
						:aria-label="item === 'previous' ? t('Previous 5 pages') : t('Next 5 pages')"
						@click="change(modelValue + (item === 'previous' ? -5 : 5))"
					>
						•••
					</button></template
				></template
			>
			<button
				type="button"
				class="ui-pagination__item"
				:aria-label="t('Next page')"
				:disabled="disabled || loading || (cursor ? !cursor.hasNext : modelValue >= pages)"
				@click="cursor ? emit('next') : change(modelValue + 1)"
			>
				<UiLucideIcon name="ArrowRight" :size="15" />
			</button> </template
		><select
			v-if="showSizeChanger"
			class="ui-pagination__size"
			:value="pageSize"
			:disabled="disabled || loading"
			:aria-label="t('Items per page')"
			@change="resize"
		>
			<option v-for="size in pageSizeOptions" :key="size" :value="size">{{ t("{count} per page", { count: size }) }}</option>
		</select>
	</nav>
</template>
