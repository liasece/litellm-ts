<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { ref, watch } from "vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import PlaygroundChatComponent from "./chat/PlaygroundChatComponent.vue";
import PlaygroundCompareComponent from "./compare/PlaygroundCompareComponent.vue";
const tab = ref("chat");
// 比较页首次打开后保留实例，否则切回对话会中止比较任务并丢失输入。
const visitedCompare = ref(false);
watch(tab, (key) => {
	if (key === "compare") visitedCompare.value = true;
});
const tabs = [
	{
		key: "chat",
		get label() {
			return t("Chat");
		},
	},
	{
		key: "compare",
		get label() {
			return t("Compare");
		},
	},
];
</script>
<template>
	<section class="pg-page">
		<UiTabs v-model="tab" :items="tabs" appearance="tremor" /><PlaygroundChatComponent
			v-show="tab === 'chat'"
			:active="tab === 'chat'"
		/><PlaygroundCompareComponent v-if="visitedCompare" v-show="tab === 'compare'" />
	</section>
</template>
<style>
.pg-page {
	display: flex;
	flex-direction: column;
	gap: 8px;
}

/* 桌面端在标签栏下分配剩余高度，避免用视口高度猜测导航栏和页边距占用的空间。 */
@media (min-width: 1024px) {
	.pg-page {
		height: 100%;
	}
	.pg-page > .ui-tabs {
		flex: none;
	}
	.pg-page > .pg-chat,
	.pg-page > .pg-compare {
		flex: 1;
		min-height: 440px;
	}
}
</style>
