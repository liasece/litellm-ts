<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import { parseRequestMessages, parseResponseMessage } from "../../logic/PrettyMessagesParseLogic";
import { hasRequestMetaBody, parseRequestMeta } from "../../logic/PrettyMessagesMetaLogic";
import { copyDetail } from "../../logic/LogDetailsDisplayLogic";
import PrettySectionHeaderComponent from "./PrettySectionHeaderComponent.vue";
import PrettyCollapsibleComponent from "./PrettyCollapsibleComponent.vue";
import PrettySimpleMessageComponent from "./PrettySimpleMessageComponent.vue";
import PrettyInputToolsComponent from "./PrettyInputToolsComponent.vue";
import PrettyRealtimeComponent from "./PrettyRealtimeComponent.vue";
import { isRealtimeResponse } from "../../logic/PrettyMessagesRealtimeLogic";
import UiTag from "../../../platform/ui/UiTag.vue";
import PrivacyPlaceholderText from "../../../content/ui/PrivacyPlaceholderText.vue";
const props = defineProps<{
	request: unknown;
	response: unknown;
	errorText?: string;
	metaRequest?: unknown;
	metrics?: { prompt_tokens?: number; completion_tokens?: number; input_cost?: number; output_cost?: number };
}>();
const messages = computed(() => parseRequestMessages(props.request)),
	responseMessage = computed(() => parseResponseMessage(props.response));
const meta = computed(() =>
	parseRequestMeta(props.metaRequest && hasRequestMetaBody(props.metaRequest) ? props.metaRequest : props.request),
);
const system = computed(() => messages.value.find((message) => message.role === "system"));
const conversation = computed(() => messages.value.filter((message) => message.role !== "system"));
const history = computed(() => conversation.value.slice(0, -1)),
	last = computed(() => conversation.value.at(-1));
const inputCollapsed = ref(false),
	outputCollapsed = ref(false);
function copyOutput() {
	const content = responseMessage.value?.content;
	const error = props.errorText;
	const text = content && error ? `${content}\n\n${t("Downstream error")}\n${error}` : content || error;
	if (text) void copyDetail(text, "Output copied");
}
const hasMeta = computed(
	() =>
		meta.value.reasoningEffort !== undefined ||
		meta.value.thinkingBudget !== undefined ||
		meta.value.tools.length ||
		meta.value.temperature !== undefined ||
		meta.value.topP !== undefined ||
		meta.value.maxTokens !== undefined ||
		meta.value.stream !== undefined,
);
</script>
<template>
	<PrettyRealtimeComponent v-if="isRealtimeResponse(response)" :response="response" :metrics="metrics" />
	<div v-else>
		<div v-if="hasMeta" class="pretty-meta-tags">
			<UiTag v-if="meta.stream" color="geekblue">{{ t("streaming") }}</UiTag
			><UiTag v-if="meta.reasoningEffort !== undefined" color="purple">{{ t("Reasoning:") }} {{ meta.reasoningEffort }}</UiTag
			><UiTag v-if="meta.thinkingBudget !== undefined" color="purple"
				>{{ t("Thinking budget:") }} {{ meta.thinkingBudget }} tokens</UiTag
			><UiTag v-if="meta.tools.length" color="blue"
				>{{ t("Tools:") }}
				{{
					meta.tools
						.slice(0, 3)
						.map((tool) => tool.name)
						.join(", ")
				}}{{ meta.tools.length > 3 ? " +" + (meta.tools.length - 3) : "" }}</UiTag
			><UiTag v-if="meta.temperature !== undefined">temperature: {{ meta.temperature }}</UiTag
			><UiTag v-if="meta.topP !== undefined">top_p: {{ meta.topP }}</UiTag
			><UiTag v-if="meta.maxTokens !== undefined">max_tokens: {{ meta.maxTokens }}</UiTag>
		</div>
		<div v-if="messages.length || meta.tools.length" class="pretty-card pretty-card--input">
			<PrettySectionHeaderComponent
				type="input"
				:tokens="metrics?.prompt_tokens"
				:cost="metrics?.input_cost"
				:collapsed="inputCollapsed"
				@toggle="inputCollapsed = !inputCollapsed"
				@copy="copyDetail(last?.content || '', 'Input copied')"
			/>
			<div class="pretty-card__animation" :class="{ 'pretty-card__animation--collapsed': inputCollapsed }">
				<div class="pretty-card__body">
					<PrettyCollapsibleComponent
						class="pretty-collapsible-slot"
						v-if="system?.content"
						:default-open="system.content.length < 200"
						><template #label
							><span class="pretty-label">{{ t("SYSTEM") }}</span
							><span class="pretty-label">({{ system.content.length.toLocaleString() }} {{ t("chars)") }}</span></template
						>
						<div class="pretty-text"><PrivacyPlaceholderText :text="system.content" /></div
					></PrettyCollapsibleComponent>
					<PrettyCollapsibleComponent
						class="pretty-collapsible-slot"
						v-if="history.length"
						:label="t('HISTORY (') + history.length + ' ' + t('message') + (history.length === 1 ? '' : 's') + ')'"
						><template v-for="(message, index) in history" :key="index"
							><div v-if="message.missingBlockRef" class="pretty-block-ref-missing">
								{{ t("This content is no longer available in the log block storage") }}
							</div>
							<PrettySimpleMessageComponent
								v-else
								:label="message.role.toUpperCase()"
								:content="message.content"
								:tool-calls="message.toolCalls"
								:parts="message.parts"
								class="pretty-message-slot"
								compact
						/></template>
					</PrettyCollapsibleComponent>
					<PrettyInputToolsComponent :tools="meta.tools" />
					<div v-if="last?.missingBlockRef" class="pretty-block-ref-missing">
						{{ t("This content is no longer available in the log block storage") }}
					</div>
					<PrettySimpleMessageComponent
						v-else-if="last"
						:label="last.role.toUpperCase()"
						:content="last.content"
						:tool-calls="last.toolCalls"
						:parts="last.parts"
					/>
				</div>
			</div>
		</div>
		<div class="pretty-card">
			<PrettySectionHeaderComponent
				type="output"
				:tokens="metrics?.completion_tokens"
				:cost="metrics?.output_cost"
				:collapsed="outputCollapsed"
				@toggle="outputCollapsed = !outputCollapsed"
				@copy="copyOutput"
			/>
			<div class="pretty-card__animation" :class="{ 'pretty-card__animation--collapsed': outputCollapsed }">
				<div class="pretty-card__body">
					<PrettySimpleMessageComponent
						v-if="responseMessage"
						:label="t('ASSISTANT')"
						:content="responseMessage.content"
						:tool-calls="responseMessage.toolCalls"
						:parts="responseMessage.parts"
					/>
					<div v-if="errorText" class="ld-error-raw">
						<strong>{{ t("Downstream error") }}</strong>
						<pre>{{ errorText }}</pre>
					</div>
					<span v-else-if="!responseMessage" class="ld-secondary" style="font-size: 13px; font-style: italic">{{
						t("No response data available")
					}}</span>
				</div>
			</div>
		</div>
	</div>
</template>

<style scoped>
.pretty-message-slot {
	margin-bottom: 8px;
}
</style>
