<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import { searchToolsApi } from "../data/SearchToolsData";
import { cleanSearchError } from "../logic/SearchToolLogic";
import ProviderLogo from "../../providers/ui/ProviderLogoComponent.vue";
import type { SearchConnectionResult } from "../support/SearchToolModels";
const props = defineProps<{ params: Record<string, unknown> }>();
const emit = defineEmits<{ complete: []; success: [] }>();
const providerName = computed(() => String(props.params.search_provider || ""));
const providerLogo = computed(() => (providerName.value ? "/ui/assets/logos/" + providerName.value + ".png" : null));
const loading = ref(true),
	result = ref<SearchConnectionResult | null>(null),
	details = ref(false),
	controller = new AbortController();
onMounted(async () => {
	try {
		result.value = await searchToolsApi.test(props.params, controller.signal);
		if (result.value.status === "success") emit("success");
	} catch (error) {
		if (!controller.signal.aborted)
			result.value = {
				status: "error",
				message: error instanceof Error ? error.message : t("Unknown error occurred"),
				error_type: "NetworkError",
			};
	} finally {
		loading.value = false;
		emit("complete");
	}
});
onBeforeUnmount(() => controller.abort());
</script>
<template>
	<div class="tools-connection-result">
		<div v-if="loading" class="tools-connection-loading">
			<span class="tools-connection-spinner" /><span class="tools-provider-cell"
				><ProviderLogo v-if="providerName" :provider="providerName" :logo="providerLogo" />{{ t("Testing connection to") }}
				{{ providerName || t("search provider") }}...</span
			>
		</div>
		<template v-else-if="result"
			><div v-if="result.status === 'success'" class="tools-connection-success">
				<UiIcon name="CheckCircleFilled" :size="24" />
				<div>
					<strong class="tools-provider-cell"
						><ProviderLogo v-if="providerName" :provider="providerName" :logo="providerLogo" />{{ t("Connection to") }}
						{{ providerName }} {{ t("successful!") }}</strong
					>
					<p v-if="result.test_query">
						{{ t("Test query:") }} <code>{{ result.test_query }}</code>
					</p>
					<p v-if="result.results_count !== undefined">{{ t("Results retrieved:") }} {{ result.results_count }}</p>
				</div>
			</div>
			<div v-else>
				<h3 class="tools-provider-cell">
					<UiIcon name="WarningOutlined" :size="24" /><ProviderLogo
						v-if="providerName"
						:provider="providerName"
						:logo="providerLogo"
					/>{{ t("Connection to") }} {{ providerName || t("search provider") }} {{ t("failed") }}
				</h3>
				<div class="tools-connection-error">
					<strong>{{ t("Error:") }}</strong>
					<p>{{ cleanSearchError(result.message) }}</p>
					<small v-if="result.error_type"
						>{{ t("Error type:") }} <code>{{ result.error_type }}</code></small
					><UiButton v-if="result.message" variant="link" @click="details = !details">{{
						details ? t("Hide Details") : t("Show Details")
					}}</UiButton>
				</div>
				<div v-if="details" class="tools-connection-full">
					<strong>{{ t("Full Error Details") }}</strong>
					<pre>{{ result.message }}</pre>
				</div>
				<aside>
					<strong>{{ t("Troubleshooting tips:") }}</strong>
					<ul>
						<li>{{ t("Verify your API key is correct and active") }}</li>
						<li>{{ t("Check if the search provider service is operational") }}</li>
						<li>{{ t("Ensure you have sufficient credits/quota with the provider") }}</li>
						<li>{{ t("Review the provider's documentation for any additional requirements") }}</li>
					</ul>
				</aside>
			</div>
			<footer>
				<a href="https://docs.litellm.ai/docs/search" target="_blank" rel="noopener noreferrer"
					><UiIcon name="InfoCircleOutlined" />{{ t("View Search Documentation") }}</a
				>
			</footer></template
		>
	</div>
</template>
