<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import type { SessionTimelineInternalCall } from "../../../support/SessionTimelineModels";
import {
	capabilityLabel,
	formatDurationMs,
	internalStageLabel,
	summarizeTextPreview,
	summarizeToolArguments,
	toolArgumentEntries,
} from "../../../logic/SessionTimelineContentLogic";
import { useMoneyFormatter } from "../../../../formatting/stores/PriceDisplayStore";
import UiLucideIcon from "../../../../platform/ui/UiLucideIcon.vue";
import PrivacyPlaceholderText from "../../../../content/ui/PrivacyPlaceholderText.vue";
import RichTextContent from "../../../../content/ui/RichTextContent.vue";
import { detectRichTextFormat } from "../../../../content/logic/RichTextLogic";
import { useClippedPreview } from "../../../logic/useClippedPreview";
const props = withDefaults(defineProps<{ call: SessionTimelineInternalCall; nested?: boolean }>(), { nested: false });
const money = useMoneyFormatter();
const expanded = ref(false);
const previewElement = ref<HTMLElement | null>(null);
const previewClipped = useClippedPreview(previewElement, () => [props.call, expanded.value]);
const failed = computed(() => String(props.call.status ?? "").toLowerCase() === "failure" || props.call.error !== undefined);
const argumentsList = computed(() => toolArgumentEntries(props.call.arguments));
const argumentSummary = computed(() => summarizeToolArguments(props.call.arguments));
const duration = computed(() => formatDurationMs(props.call.duration_ms));
const richOutput = computed(() => (props.call.output ? detectRichTextFormat(props.call.output) !== "plain" : false));
const icon = computed(() =>
	props.call.capability === "vision" ? "Eye" : props.call.capability === "image_generation" ? "Sparkles" : "Globe",
);
const preview = computed(() => {
	const output = props.call.error || props.call.output || "";
	if (output) return summarizeTextPreview(output, 200);
	if (!props.call.thinking) return summarizeTextPreview("", 200);
	const thinking = summarizeTextPreview(props.call.thinking, 200);
	return { ...thinking, text: thinking.text ? `思考：${thinking.text}` : "" };
});
</script>
<template>
	<section
		class="session-internal-call"
		:class="{ 'session-internal-call--nested': nested, 'session-internal-call--error': failed }"
		:aria-label="t('Internal call') + ' ' + capabilityLabel(call.capability)"
	>
		<button
			type="button"
			:aria-expanded="expanded"
			:aria-label="(expanded ? t('Collapse') : t('Expand')) + t('Internal call') + ' ' + capabilityLabel(call.capability)"
			@click="expanded = !expanded"
		>
			<span class="session-internal-call__icon"><UiLucideIcon :name="icon" :size="14" /></span
			><span class="session-internal-call__summary"
				><span class="session-internal-call__title"
					><strong>{{ capabilityLabel(call.capability) }}</strong
					><span v-if="internalStageLabel(call.stage)" class="session-internal-call__stage">{{
						internalStageLabel(call.stage)
					}}</span
					><span class="session-internal-call__model">{{ call.model }}</span></span
				><span v-if="argumentSummary" class="session-internal-call__argument-summary"
					><PrivacyPlaceholderText :text="argumentSummary" /></span
				><span
					ref="previewElement"
					class="session-internal-call__preview"
					:class="{
						'session-internal-call__preview--full': !preview.truncated,
						'session-internal-call__preview--clipped': previewClipped,
					}"
					><PrivacyPlaceholderText :text="preview.text || t('No text output')" /></span></span
			><span class="session-internal-call__metrics"
				><span v-if="duration">{{ duration }}</span
				><span>{{ money(call.spend) }}</span
				><span>{{ call.total_tokens.toLocaleString() }} tok</span></span
			><span class="session-internal-call__control">{{ expanded ? t("Collapse") : t("Expand") }}</span
			><UiLucideIcon name="ChevronDown" :size="14" :style="{ transform: expanded ? 'rotate(180deg)' : undefined }" />
		</button>
		<div v-if="expanded" class="session-internal-call__body">
			<div class="session-internal-call__meta">
				<span class="ld-mono">{{ call.request_id }}</span>
				<span v-if="call.executor">{{ t("Executor") }} {{ call.executor }}</span>
				<span v-if="call.credential">{{ t("Credential") }} {{ call.credential }}</span>
				<span v-if="call.tool_call_ids?.length" class="ld-mono">{{ t("Tool calls") }} {{ call.tool_call_ids.join(", ") }}</span>
			</div>
			<div v-if="call.thinking" class="session-internal-call__block">
				<div class="session-internal-call__heading">
					{{ t("Reasoning")
					}}<span v-if="call.thinking_truncated" class="session-internal-call__truncated">{{ t("Truncated") }}</span>
				</div>
				<pre><PrivacyPlaceholderText :text="call.thinking" /></pre>
			</div>
			<div v-if="argumentsList.length" class="session-internal-call__block">
				<div class="session-internal-call__heading">{{ t("Call arguments") }}</div>
				<dl class="session-internal-call__arguments">
					<template v-for="entry in argumentsList" :key="entry.key"
						><dt>{{ entry.key }}</dt>
						<dd :class="{ 'session-internal-call__value--structured': entry.structured }">
							<PrivacyPlaceholderText :text="entry.value" /></dd
					></template>
				</dl>
			</div>
			<div v-if="call.error" class="session-internal-call__block session-internal-call__block--error">
				<div class="session-internal-call__heading">{{ t("Execution failed") }}</div>
				<pre><PrivacyPlaceholderText :text="call.error" /></pre>
			</div>
			<div v-if="call.output" class="session-internal-call__block">
				<div class="session-internal-call__heading">
					{{ t("Returned result")
					}}<span v-if="call.output_truncated" class="session-internal-call__truncated">{{ t("Truncated") }}</span>
				</div>
				<RichTextContent v-if="richOutput" :source="call.output" />
				<pre v-else><PrivacyPlaceholderText :text="call.output" /></pre>
			</div>
			<div v-if="!call.thinking && !argumentsList.length && !call.output && !call.error" class="session-internal-call__empty">
				{{ t("This call has no recorded input or output to display.") }}
			</div>
		</div>
	</section>
</template>
