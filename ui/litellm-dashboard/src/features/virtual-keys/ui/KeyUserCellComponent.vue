<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiPopover from "../../platform/ui/UiPopover.vue";
const props = defineProps<{ userId?: string | null; userAlias?: string | null; userEmail?: string | null }>();
function copy(value: string) {
	void copyText(value).catch(() => undefined);
}
</script>
<template>
	<span v-if="!userId && !userAlias && !userEmail">-</span>
	<UiPopover v-else placement="bottomLeft"
		><span class="vk-user-cell">{{
			userId === "default_user_id" && !userAlias && !userEmail ? t("Default Proxy Admin") : userAlias || userEmail || userId
		}}</span
		><template #content
			><div class="vk-user-popover">
				<div
					v-for="field in [
						{ label: 'User Alias', value: props.userAlias },
						{ label: 'User Email', value: props.userEmail },
						{ label: 'User ID', value: props.userId },
					]"
					:key="field.label"
				>
					<span>{{ field.label }}</span>
					<div>
						<code>{{ field.value || "-" }}</code
						><button v-if="field.value" type="button" :aria-label="t('Copy') + ' ' + field.label" @click="copy(field.value)">
							<UiIcon name="CopyOutlined" />
						</button>
					</div>
				</div></div></template
	></UiPopover>
</template>
