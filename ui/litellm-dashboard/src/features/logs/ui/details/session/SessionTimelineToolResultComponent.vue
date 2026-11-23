<script setup lang="ts">
import { computed, ref } from "vue";
import type { SessionTimelineEvent } from "../../../support/SessionTimelineModels";
import { safeJsonStringify } from "../../../logic/PrettyMessagesBlocksLogic";
import { summarizeTextPreview, summarizeToolArguments, toolArgumentEntries } from "../../../logic/SessionTimelineContentLogic";
import UiLucideIcon from "../../../../platform/ui/UiLucideIcon.vue";
import PrettyMessagePartsComponent from "../PrettyMessagePartsComponent.vue";
import PrivacyPlaceholderText from "../../../../content/ui/PrivacyPlaceholderText.vue";
import RichTextContent from "../../../../content/ui/RichTextContent.vue";
import { detectRichTextFormat } from "../../../../content/logic/RichTextLogic";
import SessionTimelineInternalCallComponent from "./SessionTimelineInternalCallComponent.vue";
const props = defineProps<{ item: SessionTimelineEvent }>();
const expanded = ref(false),
	result = computed(() => props.item.parts?.find((part) => part.kind === "tool_result")),
	call = computed(() => props.item.call ?? props.item.parts?.find((part) => part.kind === "tool_call")),
	name = computed(() => result.value?.name?.trim() || call.value?.name?.trim() || "未命名工具");
const argumentsValue = computed<Record<string, unknown> | undefined>(() => {
	const data = call.value?.data;
	return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
});
const argumentsList = computed(() => toolArgumentEntries(argumentsValue.value)),
	argumentSummary = computed(() => summarizeToolArguments(argumentsValue.value)),
	internalCalls = computed(() => props.item.internal_calls ?? []);
const detail = computed(
	() =>
		result.value?.text ||
		(result.value?.data !== undefined ? safeJsonStringify(result.value.data, true) : props.item.content || "（空输出）"),
);
const collapsedDetail = computed(() => summarizeTextPreview(detail.value));
const richDetail = computed(() => detectRichTextFormat(detail.value) !== "plain");
const failed = computed(
	() =>
		result.value?.isError === true ||
		["error", "failed", "failure"].includes(String(result.value?.status ?? props.item.status ?? "").toLowerCase()),
);
</script>
<template>
	<section class="session-tool-result" :class="{ 'session-tool-result--error': failed }" :aria-label="'工具结果 ' + name">
		<button
			type="button"
			:aria-expanded="expanded"
			:aria-label="(expanded ? '收起' : '展开') + '工具结果 ' + name"
			@click="expanded = !expanded"
		>
			<span class="session-tool-result__icon"><UiLucideIcon name="Terminal" :size="15" /></span
			><span class="session-tool-result__summary"
				><span
					><strong>{{ name }}</strong
					><span class="session-tool-result__status">{{ failed ? "执行失败" : result?.status || "已返回" }}</span
					><span v-if="internalCalls.length" class="session-tool-result__internal-count"
						>{{ internalCalls.length }} 个内部调用</span
					></span
				><span v-if="argumentSummary" class="session-tool-result__arguments"
					><PrivacyPlaceholderText :text="argumentSummary" /></span
				><span class="session-tool-result__preview" :class="{ 'session-tool-result__preview--full': !collapsedDetail.truncated }"
					><PrivacyPlaceholderText :text="collapsedDetail.text || '（空输出）'" /></span
			></span>
			<span class="session-tool-result__control">{{ expanded ? "收起" : "展开" }}</span
			><UiLucideIcon name="ChevronDown" :size="15" :style="{ transform: expanded ? 'rotate(180deg)' : undefined }" />
		</button>
		<div v-if="expanded" role="region" :aria-label="'工具结果全文 ' + name" class="session-tool-result__body">
			<div class="session-tool-result__meta">
				<span>{{ detail.length.toLocaleString("zh-CN") }} 字符</span
				><span v-if="result?.id" class="ld-mono ld-truncate">{{ result.id }}</span>
			</div>
			<div v-if="argumentsList.length" class="session-tool-result__section">
				<div class="session-tool-result__heading">调用参数</div>
				<dl class="session-tool-arguments">
					<template v-for="entry in argumentsList" :key="entry.key"
						><dt>{{ entry.key }}</dt>
						<dd :class="{ 'session-tool-arguments__value--structured': entry.structured }">
							<PrivacyPlaceholderText :text="entry.value" /></dd
					></template>
				</dl>
			</div>
			<div class="session-tool-result__section">
				<div class="session-tool-result__heading">返回结果</div>
				<div v-if="result?.parts?.length" class="session-tool-result__structured">
					<PrettyMessagePartsComponent :parts="result.parts" :image-sources="item.image_sources" />
				</div>
				<RichTextContent v-else-if="richDetail" :source="detail" :image-sources="item.image_sources" />
				<pre v-else><PrivacyPlaceholderText :text="detail" /></pre>
			</div>
			<div v-if="internalCalls.length" class="session-tool-result__section">
				<div class="session-tool-result__heading">
					内部调用<span>{{ internalCalls.length }}</span>
				</div>
				<div class="session-tool-result__internal-calls">
					<SessionTimelineInternalCallComponent v-for="nested in internalCalls" :key="nested.id" :call="nested" nested />
				</div>
			</div>
		</div>
	</section>
</template>
