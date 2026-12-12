<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import type { SessionTimelineEvent } from "../../../support/SessionTimelineModels";
import type { MessagePart } from "../../../support/PrettyMessagesModels";
import { safeJsonStringify } from "../../../logic/PrettyMessagesBlocksLogic";
import { summarizeTextPreview, summarizeToolArguments, toolArgumentEntries } from "../../../logic/SessionTimelineContentLogic";
import UiLucideIcon from "../../../../platform/ui/UiLucideIcon.vue";
import PrettyMessagePartsComponent from "../PrettyMessagePartsComponent.vue";
import MarkdownImageComponent from "../../../../content/ui/MarkdownImageComponent.vue";
import { messageImageSource } from "../../../logic/SessionTimelineImageLogic";
import PrivacyPlaceholderText from "../../../../content/ui/PrivacyPlaceholderText.vue";
import RichTextContent from "../../../../content/ui/RichTextContent.vue";
import { detectRichTextFormat } from "../../../../content/logic/RichTextLogic";
import SessionTimelineInternalCallComponent from "./SessionTimelineInternalCallComponent.vue";
import { useClippedPreview } from "../../../logic/useClippedPreview";
const props = defineProps<{ item: SessionTimelineEvent; collapsibleThinking?: boolean }>();
const previewElement = ref<HTMLElement | null>(null);
const previewClipped = useClippedPreview(previewElement, () => [props.item, expanded.value]);
const expanded = ref(false),
	result = computed(() => props.item.parts?.find((part) => part.kind === "tool_result")),
	call = computed(() => props.item.call ?? props.item.parts?.find((part) => part.kind === "tool_call")),
	name = computed(() => result.value?.name?.trim() || call.value?.name?.trim() || t("Unnamed tool"));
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
		(result.value?.data !== undefined ? safeJsonStringify(result.value.data, true) : props.item.content || t("(empty output)")),
);
const collapsedDetail = computed(() => summarizeTextPreview(detail.value));
/**
 * read_image 等工具把图片放在结构化结果的嵌套 parts 里。折叠态只显示摘要文字时，
 * 用户仍要再展开才能看到图片；这里把可渲染图片提出来做缩略图，展开后由完整结果区
 * 统一呈现，避免同一张图出现两次。
 */
const resultImages = computed(() => {
	const images: Array<{ src: string; alt: string }> = [];
	const visit = (parts: readonly MessagePart[] | undefined): void => {
		for (const part of parts ?? []) {
			if (part.kind === "image") {
				const src = messageImageSource(part);
				if (src) {
					const caption = part.text && !part.text.startsWith("data:image/") ? part.text : undefined;
					images.push({ src: src, alt: caption || part.label || t("Image") });
				}
			}
			visit(part.parts);
		}
	};
	visit(result.value?.parts);
	return images;
});
const richDetail = computed(() => detectRichTextFormat(detail.value) !== "plain");
const failed = computed(
	() =>
		result.value?.isError === true ||
		["error", "failed", "failure"].includes(String(result.value?.status ?? props.item.status ?? "").toLowerCase()),
);
</script>
<template>
	<section class="session-tool-result" :class="{ 'session-tool-result--error': failed }" :aria-label="t('Tool result') + ' ' + name">
		<button
			type="button"
			:aria-expanded="expanded"
			:aria-label="(expanded ? t('Collapse') : t('Expand')) + t('Tool result') + ' ' + name"
			@click="expanded = !expanded"
		>
			<span class="session-tool-result__icon"><UiLucideIcon name="Terminal" :size="15" /></span
			><span class="session-tool-result__summary"
				><span
					><strong>{{ name }}</strong
					><span class="session-tool-result__status">{{ failed ? t("Execution failed") : result?.status || t("Returned") }}</span
					><span v-if="internalCalls.length" class="session-tool-result__internal-count"
						>{{ internalCalls.length }} {{ t("internal calls") }}</span
					></span
				><span v-if="argumentSummary" class="session-tool-result__arguments"
					><PrivacyPlaceholderText :text="argumentSummary" /></span
				><span
					ref="previewElement"
					class="session-tool-result__preview"
					:class="{
						'session-tool-result__preview--full': !collapsedDetail.truncated,
						'session-tool-result__preview--clipped': previewClipped,
					}"
					><PrivacyPlaceholderText :text="collapsedDetail.text || t('(empty output)')" /></span
			></span>
			<span class="session-tool-result__control">{{ expanded ? t("Collapse") : t("Expand") }}</span
			><UiLucideIcon name="ChevronDown" :size="15" :style="{ transform: expanded ? 'rotate(180deg)' : undefined }" />
		</button>
		<div v-if="!expanded && resultImages.length" class="session-tool-result__media">
			<MarkdownImageComponent v-for="(image, index) in resultImages" :key="index" :src="image.src" :alt="image.alt" preview />
		</div>
		<div v-if="expanded" role="region" :aria-label="t('Full tool result') + ' ' + name" class="session-tool-result__body">
			<div class="session-tool-result__meta">
				<span>{{ detail.length.toLocaleString("zh-CN") }} {{ t("characters") }}</span
				><span v-if="result?.id" class="ld-mono ld-truncate">{{ result.id }}</span>
			</div>
			<div v-if="argumentsList.length" class="session-tool-result__section">
				<div class="session-tool-result__heading">{{ t("Call arguments") }}</div>
				<dl class="session-tool-arguments">
					<template v-for="entry in argumentsList" :key="entry.key"
						><dt>{{ entry.key }}</dt>
						<dd :class="{ 'session-tool-arguments__value--structured': entry.structured }">
							<PrivacyPlaceholderText :text="entry.value" /></dd
					></template>
				</dl>
			</div>
			<div class="session-tool-result__section">
				<div class="session-tool-result__heading">{{ t("Returned result") }}</div>
				<div v-if="result?.parts?.length" class="session-tool-result__structured">
					<PrettyMessagePartsComponent
						:parts="result.parts"
						:image-sources="item.image_sources"
						:collapsible-thinking="collapsibleThinking"
					/>
				</div>
				<RichTextContent v-else-if="richDetail" :source="detail" :image-sources="item.image_sources" />
				<pre v-else><PrivacyPlaceholderText :text="detail" /></pre>
			</div>
			<div v-if="internalCalls.length" class="session-tool-result__section">
				<div class="session-tool-result__heading">
					{{ t("Internal call") }}<span>{{ internalCalls.length }}</span>
				</div>
				<div class="session-tool-result__internal-calls">
					<SessionTimelineInternalCallComponent v-for="nested in internalCalls" :key="nested.id" :call="nested" nested />
				</div>
			</div>
		</div>
	</section>
</template>
