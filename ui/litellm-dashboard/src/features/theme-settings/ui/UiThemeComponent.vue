<script setup lang="ts">
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import { t } from "@/features/platform/i18n/Locale";
import { onBeforeUnmount, ref, watch } from "vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import { themeSettingsApi } from "../data/ThemeSettingsData";
import notification from "../../notifications/logic/NotificationManager";
import "./UiThemeStyles.css";
const application = useApplicationStore(),
	logo = ref(""),
	favicon = ref(""),
	pending = ref(false);
watch(
	() => application.state.theme,
	(theme) => {
		logo.value = theme.logo_url ?? "";
		favicon.value = theme.favicon_url ?? "";
	},
	{ immediate: true },
);
let previewTimer: ReturnType<typeof setTimeout> | undefined;
function input(type: "logo" | "favicon", value: unknown) {
	if (type === "logo") logo.value = String(value ?? "");
	else favicon.value = String(value ?? "");
	// 更新地址会立即触发浏览器下载，等用户暂停输入再预览。
	clearTimeout(previewTimer);
	previewTimer = setTimeout(() => {
		application.state.themePreview = { logo_url: logo.value || null, favicon_url: favicon.value || null };
	}, 250);
}
onBeforeUnmount(() => {
	clearTimeout(previewTimer);
	application.state.themePreview = null;
});
async function save(reset = false) {
	if (pending.value || application.state.themeStatus !== "ready") return;
	clearTimeout(previewTimer);
	const next = { logo_url: reset ? "" : logo.value, favicon_url: reset ? "" : favicon.value };
	pending.value = true;
	try {
		await themeSettingsApi.save(next.logo_url, next.favicon_url);
		application.state.theme = next;
		notification.success(reset ? t("Theme settings reset to default!") : t("Theme settings updated successfully!"));
	} catch {
		notification.fromBackend(reset ? t("Failed to reset theme settings") : t("Failed to update theme settings"));
	} finally {
		application.state.themePreview = null;
		pending.value = false;
	}
}
</script>
<template>
	<div class="ui-page-stack theme-settings">
		<UiPageHeader :title="t('UI Theme Customization')">
			<template #description>{{ t("Customize your LiteLLM admin dashboard with a custom logo and favicon.") }}</template>
		</UiPageHeader>
		<UiAlert v-if="application.state.themeStatus === 'error'" type="error" :title="t('Failed to load dashboard settings')">
			<template #action
				><UiButton @click="application.loadTheme">{{ t("Retry") }}</UiButton></template
			>
		</UiAlert>
		<p v-else-if="application.state.themeStatus !== 'ready'" role="status">{{ t("Loading...") }}</p>
		<UiCard v-else>
			<div class="theme-settings-fields">
				<label
					><strong>{{ t("Custom Logo URL") }}</strong
					><UiInput
						:disabled="pending"
						:model-value="logo"
						appearance="tremor"
						placeholder="https://example.com/logo.png"
						@update:model-value="input('logo', $event)"
					/><small>{{ t("Enter a URL for your custom logo or leave empty for default") }}</small></label
				>
				<label
					><strong>{{ t("Custom Favicon URL") }}</strong
					><UiInput
						:disabled="pending"
						:model-value="favicon"
						appearance="tremor"
						placeholder="https://example.com/favicon.ico"
						@update:model-value="input('favicon', $event)"
					/><small>{{ t("Enter a URL for your custom favicon (.ico, .png, or .svg) or leave empty for default") }}</small></label
				>
				<div class="theme-settings-actions">
					<UiButton appearance="tremor" variant="primary" :loading="pending" :disabled="pending" @click="save()">{{
						t("Save Changes")
					}}</UiButton
					><UiButton appearance="tremor" :loading="pending" :disabled="pending" class="theme-reset" @click="save(true)">{{
						t("Reset to Default")
					}}</UiButton>
				</div>
			</div>
		</UiCard>
	</div>
</template>
