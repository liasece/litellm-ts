<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref, watch } from "vue";
import MarkdownContent from "./MarkdownContent.vue";
import PrivacyPlaceholderText from "./PrivacyPlaceholderText.vue";
import { detectRichTextFormat, sanitizeRichHtml } from "../logic/RichTextLogic";

const props = withDefaults(
	defineProps<{
		source: string;
		imageSources?: Readonly<Record<string, string>>;
	}>(),
	{ imageSources: undefined },
);
const showSource = ref(false);
const format = computed(() => detectRichTextFormat(props.source));
const rich = computed(() => format.value !== "plain");
const sanitized = computed(() => (format.value === "html" ? sanitizeRichHtml(props.source) : ""));
const formatLabel = computed(() => (format.value === "html" ? "HTML" : "Markdown"));
watch(
	() => props.source,
	() => {
		showSource.value = false;
	},
);
</script>
<template>
	<div class="rich-text" :data-rich-text-format="format">
		<div v-if="rich" class="rich-text__toolbar">
			<span class="rich-text__format">{{ formatLabel }}</span>
			<div class="rich-text__tabs" role="group" :aria-label="t('Content view')">
				<button
					type="button"
					:class="{ 'rich-text__tab--active': !showSource }"
					:aria-pressed="!showSource"
					@click="showSource = false"
				>
					{{ t("Rendered") }}
				</button>
				<button
					type="button"
					:class="{ 'rich-text__tab--active': showSource }"
					:aria-pressed="showSource"
					@click="showSource = true"
				>
					{{ t("Original") }}
				</button>
			</div>
		</div>
		<pre v-if="rich && showSource" class="rich-text__source"><PrivacyPlaceholderText :text="source" /></pre>
		<!-- eslint-disable-next-line vue/no-v-html -- sanitized by sanitizeRichHtml -->
		<div v-else-if="format === 'html'" class="markdown-content rich-text__html" v-html="sanitized"></div>
		<MarkdownContent
			v-else-if="format === 'markdown'"
			:source="source"
			:image-sources="imageSources"
			image-preview
			local-image-fallback
		/>
		<div v-else class="rich-text__plain"><PrivacyPlaceholderText :text="source" /></div>
	</div>
</template>
<style>
.rich-text {
	min-width: 0;
}
.rich-text__toolbar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	margin-bottom: 8px;
}
.rich-text__format {
	display: inline-flex;
	align-items: center;
	border: 1px solid #e2e8f0;
	border-radius: 4px;
	background: #f8fafc;
	padding: 1px 6px;
	font:
		600 10px ui-monospace,
		SFMono-Regular,
		Menlo,
		monospace;
	letter-spacing: 0.02em;
	color: #64748b;
}
.rich-text__tabs {
	display: inline-flex;
	overflow: hidden;
	border: 1px solid #e2e8f0;
	border-radius: 5px;
	background: #f8fafc;
}
.rich-text__tabs button {
	border: 0;
	background: transparent;
	padding: 3px 9px;
	font-size: 11px;
	line-height: 18px;
	color: #64748b;
	cursor: pointer;
}
.rich-text__tabs button + button {
	border-left: 1px solid #e2e8f0;
}
.rich-text__tabs button:hover {
	background: #f1f5f9;
	color: #0f172a;
}
.rich-text__tabs .rich-text__tab--active {
	background: #fff;
	color: #0f172a;
	box-shadow: inset 0 0 0 1px #cbd5e1;
}
.rich-text__source,
.rich-text__plain {
	margin: 0;
	overflow: auto;
	white-space: pre-wrap;
	overflow-wrap: anywhere;
	font:
		12px/1.65 ui-monospace,
		SFMono-Regular,
		Menlo,
		monospace;
	color: #334155;
}
.rich-text__source {
	max-height: 420px;
	border-radius: 5px;
	background: #f8fafc;
	padding: 10px 12px;
}
.rich-text__plain {
	font-family: inherit;
	color: inherit;
}
.rich-text__html > :first-child {
	margin-top: 0;
}
.rich-text__html > :last-child {
	margin-bottom: 0;
}
.rich-text__html img {
	max-width: 100%;
	height: auto;
}
.rich-text__html table {
	display: table;
}
</style>
