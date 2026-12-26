<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import type { CodeInterpreterResult, EndpointType, PlaygroundMessage } from "../../support/PlaygroundModels";
import { json } from "../../logic/PlaygroundValueLogic";
import MarkdownContent from "../../../content/ui/MarkdownContent.vue";
import UiIcon from "../../../platform/ui/UiIcon.vue";
import UiButton from "../../../platform/ui/UiButton.vue";
import ModelName from "../../../providers/ui/ModelNameComponent.vue";
import PlaygroundSearchResultsComponent from "./PlaygroundSearchResultsComponent.vue";
import PlaygroundResponseMetricsComponent from "./PlaygroundResponseMetricsComponent.vue";
import PlaygroundCodeOutputComponent from "./PlaygroundCodeOutputComponent.vue";
const props = defineProps<{
		message: PlaygroundMessage;
		flat?: boolean;
		last: boolean;
		endpoint: EndpointType;
		codeResult?: CodeInterpreterResult | null;
	}>(),
	reasoning = ref(true);
const text = computed(() => (typeof props.message.content === "string" ? props.message.content : json(props.message.content, true))),
	assistant = computed(() => props.message.role === "assistant");
</script>
<template>
	<article class="pg-message" :class="{ 'pg-message--flat': flat, 'pg-message--user': message.role === 'user' }">
		<div class="pg-message__bubble">
			<div class="pg-message__heading">
				<span class="pg-message__avatar"><UiIcon :name="message.role === 'user' ? 'UserOutlined' : 'RobotOutlined'" /></span
				><strong>{{ message.role }}</strong
				><ModelName badge="compact" v-if="assistant && message.model" class="pg-message__model" :model="message.model" :size="12" />
			</div>
			<div v-if="message.reasoningContent" class="pg-message__reasoning">
				<UiButton variant="text" @click="reasoning = !reasoning"
					><template #icon><UiIcon name="BulbOutlined" /></template>{{ reasoning ? t("Hide reasoning") : t("Show reasoning")
					}}<UiIcon :name="reasoning ? 'DownOutlined' : 'RightOutlined'"
				/></UiButton>
				<div v-if="reasoning" class="pg-message__reasoning-text">
					<MarkdownContent :source="message.reasoningContent" :gfm="false" highlight-code />
				</div>
			</div>
			<PlaygroundSearchResultsComponent
				class="pg-search-slot"
				v-if="message.searchResults?.length"
				:results="message.searchResults"
			/><PlaygroundCodeOutputComponent
				class="pg-code-output-slot"
				v-if="assistant && last && endpoint === 'responses' && codeResult"
				:result="codeResult"
			/>
			<div class="pg-message__content">
				<img v-if="message.isImage" :src="text" :alt="t('Generated image')" class="pg-message__image" />
				<div v-else-if="message.isAudio" class="pg-message__audio">
					<audio :src="text" controls>{{ t("Your browser does not support the audio element.") }}</audio>
				</div>
				<template v-else
					><img
						v-if="message.imagePreviewUrl && ['chat', 'responses'].includes(endpoint) && /\[(Image|PDF) attached\]/.test(text)"
						:src="message.imagePreviewUrl"
						:alt="t('Uploaded image')"
						class="pg-message__image" /><MarkdownContent
						layout="message"
						:source="text"
						:gfm="false"
						highlight-code
						wrap-code-lines /><img
						v-if="message.image"
						:src="message.image.url"
						:alt="t('Generated image')"
						class="pg-message__image pg-mt-12"
				/></template>
			</div>
			<PlaygroundResponseMetricsComponent
				class="pg-metrics-slot"
				v-if="assistant"
				:model="message.model"
				:time-to-first-token="message.timeToFirstToken"
				:total-latency="message.totalLatency"
				:usage="message.usage"
			/>
		</div>
	</article>
</template>
