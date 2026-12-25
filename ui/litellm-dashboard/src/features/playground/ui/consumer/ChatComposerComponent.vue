<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { nextTick, ref, watch } from "vue";
import type { ChatInferenceStore } from "../../stores/ChatInferenceStore";
import ModelName from "../../../providers/ui/ModelNameComponent.vue";
const props = defineProps<{ store: ChatInferenceStore; inConversation: boolean }>(),
	textarea = ref<HTMLTextAreaElement>();
const state = props.store.state;
function resize() {
	const input = textarea.value;
	if (input) {
		input.style.height = "auto";
		input.style.height = Math.min(input.scrollHeight, 180) + "px";
	}
}
watch(
	() => state.input,
	async () => {
		await nextTick();
		resize();
	},
	{ immediate: true },
);
function key(event: KeyboardEvent) {
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
		event.preventDefault();
		void props.store.submit();
	}
}
</script>
<template>
	<div class="chat-composer" :class="{ 'is-conversation': inConversation }">
		<textarea
			ref="textarea"
			v-model="state.input"
			:placeholder="inConversation ? t('Send a message...') : t('How can I help you today?')"
			@keydown="key"
		/>
		<div>
			<div class="chat-composer__right">
				<ModelName
					v-if="!store.comparison.value"
					class="chat-composer__model"
					:model="state.selected[0]"
					:name="state.selected[0] || t('Select model')"
					v-bind="store.state.modelIcons.get(state.selected[0])"
					:size="14"
					:truncate="true"
				/>
				<button
					v-if="store.loading.value"
					type="button"
					class="chat-composer__stop"
					:aria-label="t('Stop response')"
					@click="store.stop"
				>
					<i></i></button
				><button
					v-else
					type="button"
					class="chat-composer__send"
					:disabled="!state.input.trim() || state.loadingModels || !state.selected.length"
					@click="store.submit()"
				>
					{{ t("Send") }}
				</button>
			</div>
		</div>
	</div>
</template>
