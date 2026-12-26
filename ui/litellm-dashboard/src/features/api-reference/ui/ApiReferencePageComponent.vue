<script setup lang="ts">
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import examplesData from "../data/ApiReferenceExamples.json";
import { apiReferenceBaseUrl } from "../logic/ApiReferenceLogic";
import type { ApiReferenceExample } from "../support/ApiReferenceModels";
import ApiReferenceCodeComponent from "./ApiReferenceCodeComponent.vue";
const application = useApplicationStore(),
	active = ref("0");
const examples: readonly ApiReferenceExample[] = examplesData;
const tabs = examples.map(({ key, label }) => ({ key, label }));
const selected = computed(() => examples.find((example) => example.key === active.value));
const baseUrl = computed(() => apiReferenceBaseUrl(application.state.proxySettings));
</script>
<template>
	<div class="ui-page-stack api-reference-block">
		<UiPageHeader :title="t('OpenAI Compatible Proxy: API Reference')">
			<template #description>{{
				t(
					"LiteLLM is OpenAI Compatible. This means your API Key works with the OpenAI SDK. Just replace the base_url to point to your litellm proxy. Example Below",
				)
			}}</template>
			<template #actions
				><a
					href="https://docs.litellm.ai/docs/proxy/user_keys"
					target="_blank"
					rel="noopener noreferrer"
					:title="t('Open documentation in a new tab')"
					class="api-reference-doc-link"
					><span>{{ t("API Reference Docs") }}</span
					><UiLucideIcon name="ExternalLink" :size="24" aria-hidden="true" style="width: 16px; height: 16px; opacity: 0.8" /><span
						class="api-reference-sr-only"
						>{{ t("(opens in a new tab)") }}</span
					></a
				></template
			>
		</UiPageHeader>
		<UiTabs v-model="active" appearance="tremor" :items="tabs">
			<KeepAlive>
				<ApiReferenceCodeComponent v-if="selected" :key="selected.key" :example="selected" :base-url="baseUrl" />
			</KeepAlive>
		</UiTabs>
	</div>
</template>
<style>
.api-reference-doc-link {
	display: inline-flex;
	flex-shrink: 0;
	align-items: center;
	gap: 8px;
	margin-left: 0;
	padding: 8px 14px;
	border: 1px solid #e4e4e7;
	border-radius: 12px;
	background: #ffffffcc;
	box-shadow: 0 1px 2px #0000000d;
	color: #3f3f46;
	font-size: 14px;
	line-height: 20px;
	font-weight: 500;
	text-decoration: none;
}
.api-reference-doc-link:hover {
	background: #fff;
}
.api-reference-doc-link:focus-visible {
	outline: 2px solid #3b82f6;
	outline-offset: 2px;
}
.api-reference-doc-link:active {
	transform: translateY(0.5px);
}
.api-reference-sr-only {
	position: absolute;
	width: 1px;
	height: 1px;
	padding: 0;
	margin: -1px;
	overflow: hidden;
	clip: rect(0, 0, 0, 0);
	white-space: nowrap;
	border-width: 0;
}
/* 手机端：标题与文档链接纵向排列，标签页换行而不是被裁切，复制按钮放大到触屏尺寸。 */
@media (max-width: 640px) {
	.api-reference-doc-link {
		min-height: 40px;
	}
	.api-reference-block .ui-tabs__list {
		flex-wrap: wrap;
		overflow-x: visible;
		overflow-y: visible;
		row-gap: 2px;
	}
	.api-reference-block .ui-tabs--tremor .ui-tabs__tab {
		flex: 0 0 auto;
		max-width: 100%;
		white-space: nowrap;
		overflow: visible;
		text-overflow: clip;
	}
}
</style>
