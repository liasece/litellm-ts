<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import type { MessagePart } from "../../support/PrettyMessagesModels";
import { asRecord, safeJsonStringify } from "../../logic/PrettyMessagesBlocksLogic";
import { messageImageSource } from "../../logic/SessionTimelineImageLogic";
import MarkdownContent from "../../../content/ui/MarkdownContent.vue";
import RichTextContent from "../../../content/ui/RichTextContent.vue";
import MarkdownImageComponent from "../../../content/ui/MarkdownImageComponent.vue";
import PrettySimpleToolCallComponent from "./PrettySimpleToolCallComponent.vue";
import PrivacyPlaceholderText from "../../../content/ui/PrivacyPlaceholderText.vue";
import UiLucideIcon from "../../../platform/ui/UiLucideIcon.vue";
const props = withDefaults(
	defineProps<{
		parts: MessagePart[];
		compact?: boolean;
		imageSources?: Readonly<Record<string, string>>;
		/** 时间线里思考块默认折叠；普通日志详情保持原来的展开渲染。 */
		collapsibleThinking?: boolean;
	}>(),
	{
		compact: false,
		imageSources: undefined,
		collapsibleThinking: false,
	},
);
const tones: Record<string, { background: string; border: string; color: string }> = {
	thinking: { background: "#faf5ff", border: "#e9d5ff", color: "#7e22ce" },
	redacted_thinking: { background: "#fafafa", border: "#e5e7eb", color: "#6b7280" },
	tool_result: { background: "#fff7ed", border: "#fed7aa", color: "#c2410c" },
	web_search: { background: "#eff6ff", border: "#bfdbfe", color: "#1d4ed8" },
	file_search: { background: "#eff6ff", border: "#bfdbfe", color: "#1d4ed8" },
	computer: { background: "#f0fdfa", border: "#99f6e4", color: "#0f766e" },
	code: { background: "#f8fafc", border: "#cbd5e1", color: "#334155" },
	code_result: { background: "#f8fafc", border: "#cbd5e1", color: "#334155" },
	image: { background: "#f8fafc", border: "#e2e8f0", color: "#475569" },
	document: { background: "#f8fafc", border: "#e2e8f0", color: "#475569" },
	audio: { background: "#f8fafc", border: "#e2e8f0", color: "#475569" },
	refusal: { background: "#fef2f2", border: "#fecaca", color: "#b91c1c" },
	unknown: { background: "#fffbeb", border: "#fde68a", color: "#92400e" },
};
const expandedThinking = ref<Set<string>>(new Set());
/** 思考块以组件内位置和 kind 为 key；同一事件的多段思考可以各自展开。 */
function thinkingKey(part: MessagePart, index: number): string {
	return `${part.kind}:${part.id || index}`;
}
function isThinkingPart(part: MessagePart): boolean {
	return props.collapsibleThinking && (part.kind === "thinking" || part.kind === "redacted_thinking");
}
function thinkingExpanded(part: MessagePart, index: number): boolean {
	return expandedThinking.value.has(thinkingKey(part, index));
}
function toggleThinking(part: MessagePart, index: number): void {
	const key = thinkingKey(part, index),
		next = new Set(expandedThinking.value);
	if (next.has(key)) next.delete(key);
	else next.add(key);
	expandedThinking.value = next;
}
function thinkingPreview(part: MessagePart): string {
	const text = detail(part).replace(/\s+/g, " ").trim();
	if (text) return text.length > 160 ? `${text.slice(0, 160)}…` : text;
	return part.kind === "redacted_thinking" ? t("Hidden thinking content") : t("(empty content)");
}
const displayed = computed(() => {
	const paired = new Set<number>(),
		results = new Map<number, MessagePart>();
	props.parts.forEach((part, index) => {
		if (part.kind !== "tool_call" || !part.id) return;
		const match = props.parts.findIndex(
			(candidate, i) => !paired.has(i) && candidate.kind === "tool_result" && candidate.id === part.id,
		);
		if (match >= 0) {
			paired.add(match);
			results.set(index, props.parts[match]);
		}
	});
	return props.parts.flatMap((part, index) => (paired.has(index) ? [] : [{ part, index, result: results.get(index) }]));
});
function imageSource(part: MessagePart) {
	return messageImageSource(part);
}
function detail(part: MessagePart) {
	return part.kind === "image" && (asRecord(part.data)?.truncated === true || part.text?.includes("litellm_truncated"))
		? t("Image data was truncated when the log was stored and cannot be displayed.")
		: part.text || (part.data !== undefined ? safeJsonStringify(part.data, true) : "");
}
function operationStyle(part: MessagePart) {
	const tone = tones[part.kind] ?? tones.unknown;
	return { background: tone.background, borderColor: tone.border, color: tone.color, padding: props.compact ? "7px 10px" : "10px 12px" };
}
</script>
<template>
	<div class="pretty-parts">
		<template v-for="{ part, index, result } in displayed" :key="part.kind + '-' + (part.id || index)">
			<div
				v-if="part.kind === 'text'"
				class="pretty-text pretty-message-markdown"
				data-message-part="text"
				:style="{ marginTop: index === 0 ? 0 : '8px' }"
			>
				<RichTextContent :source="part.text || ''" :image-sources="imageSources" />
			</div>
			<PrettySimpleToolCallComponent
				class="pretty-tool-slot"
				v-else-if="part.kind === 'tool_call'"
				:tool="{ id: part.id || '', name: part.name || 'unknown', arguments: asRecord(part.data) || { raw: part.data } }"
				:compact="compact"
				:badge="part.label"
				:result="result"
				><template v-if="result?.parts?.length" #result
					><PrettyMessagePartsComponent :parts="result.parts" :compact="compact" :image-sources="imageSources" /></template
			></PrettySimpleToolCallComponent>
			<div
				v-else-if="isThinkingPart(part)"
				class="pretty-operation pretty-operation--thinking"
				:data-message-part="part.kind"
				:style="operationStyle(part)"
			>
				<button
					type="button"
					class="pretty-thinking__toggle"
					data-testid="session-thinking-toggle"
					:aria-expanded="thinkingExpanded(part, index)"
					:aria-label="(thinkingExpanded(part, index) ? t('Collapse') : t('Expand')) + t('Thinking')"
					@click="toggleThinking(part, index)"
				>
					<strong class="pretty-thinking__label">{{ part.label || t("Thinking") }}</strong>
					<span class="pretty-thinking__preview"><PrivacyPlaceholderText :text="thinkingPreview(part)" /></span>
					<span class="pretty-thinking__chevron" aria-hidden="true"
						><UiLucideIcon
							name="ChevronDown"
							:size="14"
							:style="{ transform: thinkingExpanded(part, index) ? 'rotate(180deg)' : undefined }"
					/></span>
				</button>
				<div v-if="thinkingExpanded(part, index)" class="pretty-operation__markdown pretty-message-markdown pretty-thinking__body">
					<PrettyMessagePartsComponent
						v-if="part.parts?.length"
						:parts="part.parts"
						:compact="compact"
						:image-sources="imageSources"
						:collapsible-thinking="collapsibleThinking"
					/>
					<MarkdownContent
						layout="compact"
						v-else-if="detail(part)"
						:source="detail(part)"
						:image-sources="imageSources"
						image-preview
						local-image-fallback
					/>
					<span v-else class="pretty-thinking__empty">{{ t("No thinking content to display") }}</span>
				</div>
			</div>
			<div v-else class="pretty-operation" :data-message-part="part.kind" :style="operationStyle(part)">
				<div class="pretty-operation__header" :style="{ marginBottom: detail(part) || part.parts?.length ? '6px' : 0 }">
					<strong>{{ part.label }}</strong
					><span v-if="part.name" class="pretty-operation__name">{{ part.name }}</span
					><span v-if="part.status" class="pretty-operation__status" :class="{ 'ld-danger': part.isError }">{{
						part.status
					}}</span
					><span v-if="part.id" class="pretty-operation__id">{{ part.id }}</span>
				</div>
				<template v-if="part.kind === 'image' && imageSource(part)"
					><MarkdownImageComponent
						:src="imageSource(part)"
						:alt="part.text && part.text !== imageSource(part) ? part.text : part.label || t('Generated image')"
						preview
						:style="{ maxHeight: compact ? '360px' : '640px' }" />
					<div v-if="part.text && part.text !== imageSource(part)" class="pretty-operation__caption">
						<MarkdownContent
							layout="compact"
							:source="part.text"
							:image-sources="imageSources"
							image-preview
							local-image-fallback
						/></div
				></template>
				<PrettyMessagePartsComponent
					v-else-if="part.parts?.length"
					:parts="part.parts"
					:compact="compact"
					:image-sources="imageSources"
				/>
				<div
					v-else-if="detail(part) && (part.kind === 'thinking' || part.kind === 'refusal')"
					class="pretty-operation__markdown pretty-message-markdown"
				>
					<MarkdownContent
						layout="compact"
						:source="detail(part)"
						:image-sources="imageSources"
						image-preview
						local-image-fallback
					/>
				</div>
				<pre v-else-if="detail(part)"><PrivacyPlaceholderText :text="detail(part)" /></pre>
			</div>
		</template>
	</div>
</template>
