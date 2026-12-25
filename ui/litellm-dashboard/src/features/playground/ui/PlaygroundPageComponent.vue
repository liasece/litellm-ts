<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { ref } from "vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import PlaygroundChatComponent from "./chat/PlaygroundChatComponent.vue";
import PlaygroundCompareComponent from "./compare/PlaygroundCompareComponent.vue";
const tab = ref("chat");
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
		/><PlaygroundCompareComponent v-show="tab === 'compare'" />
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
