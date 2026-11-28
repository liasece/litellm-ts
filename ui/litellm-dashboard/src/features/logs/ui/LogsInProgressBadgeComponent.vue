<script setup lang="ts">
import { computed } from "vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
const props = defineProps<{ count: number }>();
// 页头只留「数字 + 标签」，解释放在 tooltip 里：数字随刷新变化，说明文字不该占一行版面。
const description = computed(() => props.count + (props.count === 1 ? " request" : " requests") + " in progress");
const tooltip =
	"Requests that are still being processed in this view. The count follows the current filters, time range and your permissions.";
</script>
<template>
	<UiTooltip :title="tooltip"
		><span class="logs-in-progress" :class="{ 'logs-in-progress--active': count > 0 }"
			><span class="logs-in-progress__dot" aria-hidden="true" /><span class="logs-in-progress__value" aria-hidden="true">{{
				count
			}}</span
			><span class="logs-in-progress__label" aria-hidden="true">in progress</span
			><!-- 视觉上数字与标签有间距，读屏需要完整句子，不能读成“26in progress”。 --><span class="ui-sr-only">{{
				description
			}}</span></span
		></UiTooltip
	>
</template>
