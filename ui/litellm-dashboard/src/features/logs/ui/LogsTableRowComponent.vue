<script setup lang="ts">
import type { LogEntry, SessionGroupRef } from "../support/LogsModels";
import type { LogsColumn } from "../support/LogsColumnModels";
import LogsTableCellComponent from "./LogsTableCellComponent.vue";
defineProps<{ log: LogEntry; columns: readonly LogsColumn[]; live: boolean; selected?: boolean }>();
defineEmits<{ select: [log: LogEntry]; key: [hash: string]; session: [group: SessionGroupRef] }>();
</script>
<template>
	<!--
		选中态自己挂在 <tr> 上：本表用 #row 插槽自定义整行，UiTable 内置的
		`ui-table__row--selected` 只作用于自动渲染分支，插槽行拿不到，所以这里补上同一个类名。
	-->
	<tr
		class="ui-table__row ui-table__row--clickable"
		tabindex="0"
		@keydown.enter.self="$emit('select', log)"
		@keydown.space.self.prevent="$emit('select', log)"
		:class="{ 'ui-table__row--selected': selected }"
		@click="$emit('select', log)"
	>
		<td
			v-for="column in columns"
			:key="column.id"
			:class="{ 'ui-table__cell--sticky-left': column.id === 'startTime' && columns[0]?.id === column.id }"
			:style="{ width: column.minWidth + 'px' }"
		>
			<LogsTableCellComponent
				:log="log"
				:column="column.id"
				:live="live"
				@key="$emit('key', $event)"
				@session="$emit('session', $event)"
			/>
		</td>
	</tr>
</template>
