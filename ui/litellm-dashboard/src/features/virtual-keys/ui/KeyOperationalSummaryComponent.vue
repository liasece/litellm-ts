<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import KeyHeroIcon from "./KeyHeroIconComponent.vue";
import "./styles/KeyOperationalSummary.css";
import { computed } from "vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import { CALLBACK_CONFIGS } from "../support/KeyCallbackSupport";
import { recordValue, selectedString, stringValues, type VirtualKey } from "../support/VirtualKeyModels";
import { keyTimestamp } from "../render/KeyTablePresentation";
import KeyBadge from "./KeyBadgeComponent.vue";
const props = defineProps<{ keyData: VirtualKey; mode: "logging" | "rotation"; card?: boolean }>();
const logging = computed(() => (Array.isArray(props.keyData.metadata.logging) ? props.keyData.metadata.logging.map(recordValue) : []));
const callbacks = computed(() => stringValues(props.keyData.metadata.litellm_disabled_callbacks));
const hasRotation = computed(
	() => props.keyData.auto_rotate || props.keyData.last_rotation_at || props.keyData.key_rotation_at || props.keyData.next_rotation_at,
);
function callbackName(name: unknown) {
	return CALLBACK_CONFIGS.find((callback) => callback.id === name)?.displayName || selectedString(name);
}
function callbackLogo(name: unknown) {
	return CALLBACK_CONFIGS.find((callback) => callback.id === name)?.logo;
}
function eventLabel(value: unknown) {
	return (
		({ success: t("Success Only"), failure: t("Failure Only"), success_and_failure: t("Success & Failure") } as Record<string, string>)[
			selectedString(value)
		] || selectedString(value)
	);
}
</script>
<template>
	<section class="vk-operational-summary" :class="{ 'vk-operational-summary--card': card }">
		<header>
			<h3>{{ mode === "logging" ? t("Logging Settings") : t("Auto-Rotation") }}</h3>
			<p v-if="card">
				{{
					mode === "logging"
						? t("Active logging integrations and disabled callbacks for this key")
						: t("Automatic key rotation settings and status for this key")
				}}
			</p>
		</header>
		<template v-if="mode === 'logging'"
			><section>
				<h4>
					<KeyHeroIcon name="CogIcon" />{{ t("Logging Integrations") }}<KeyBadge small>{{ logging.length }}</KeyBadge>
				</h4>
				<div v-if="logging.length" class="vk-summary-integrations">
					<div v-for="(config, index) in logging" :key="index" class="vk-summary-integration">
						<div>
							<img
								v-if="callbackLogo(config.callback_name)"
								:src="callbackLogo(config.callback_name)"
								:alt="callbackName(config.callback_name)"
							/><UiIcon v-else name="SettingOutlined" />
							<div>
								<strong>{{ callbackName(config.callback_name) }}</strong
								><small>{{ Object.keys(recordValue(config.callback_vars)).length }} {{ t("parameters configured") }}</small>
							</div>
						</div>
						<KeyBadge
							:color="config.callback_type === 'success' ? 'green' : config.callback_type === 'failure' ? 'red' : 'blue'"
							>{{ eventLabel(config.callback_type) }}</KeyBadge
						>
					</div>
				</div>
				<div v-else class="vk-summary-empty"><KeyHeroIcon name="CogIcon" />{{ t("No logging integrations configured") }}</div>
			</section>
			<section>
				<h4>
					<KeyHeroIcon name="BanIcon" />{{ t("Disabled Callbacks") }}<KeyBadge color="red" small>{{ callbacks.length }}</KeyBadge>
				</h4>
				<div v-if="callbacks.length" class="vk-summary-integrations">
					<div v-for="name in callbacks" :key="name" class="vk-summary-integration vk-summary-integration--disabled">
						<div>
							<img v-if="callbackLogo(name)" :src="callbackLogo(name)" :alt="callbackName(name)" /><UiIcon
								v-else
								name="StopOutlined"
							/>
							<div>
								<strong>{{ callbackName(name) }}</strong
								><small>{{ t("Disabled for this key") }}</small>
							</div>
						</div>
						<KeyBadge color="red">{{ t("Disabled") }}</KeyBadge>
					</div>
				</div>
				<div v-else class="vk-summary-empty"><KeyHeroIcon name="BanIcon" />{{ t("No callbacks disabled") }}</div>
			</section></template
		>
		<template v-else
			><section>
				<h4>
					<KeyHeroIcon name="RefreshIcon" />{{ t("Auto-Rotation")
					}}<KeyBadge :color="keyData.auto_rotate ? 'green' : 'gray'" small>{{
						keyData.auto_rotate ? t("Enabled") : t("Disabled")
					}}</KeyBadge
					><span v-if="keyData.auto_rotate && keyData.rotation_interval" class="vk-rotation-interval"
						>{{ t("• Every") }} {{ keyData.rotation_interval }}</span
					>
				</h4>
			</section>
			<section v-if="hasRotation">
				<div v-if="keyData.last_rotation_at" class="vk-rotation-record">
					<KeyHeroIcon name="ClockIcon" />
					<div>
						<strong>{{ t("Last Rotation") }}</strong>
						<p>{{ keyTimestamp(keyData.last_rotation_at) }}</p>
					</div>
				</div>
				<div v-if="keyData.key_rotation_at || keyData.next_rotation_at" class="vk-rotation-record">
					<KeyHeroIcon name="ClockIcon" />
					<div>
						<strong>{{ t("Next Scheduled Rotation") }}</strong>
						<p>{{ keyTimestamp(keyData.next_rotation_at || keyData.key_rotation_at) }}</p>
					</div>
				</div>
				<div
					v-if="keyData.auto_rotate && !keyData.last_rotation_at && !keyData.key_rotation_at && !keyData.next_rotation_at"
					class="vk-summary-empty"
				>
					<KeyHeroIcon name="ClockIcon" />{{ t("No rotation history available") }}
				</div>
			</section>
			<div v-else class="vk-summary-empty">
				<KeyHeroIcon name="RefreshIcon" />{{ t("Auto-rotation is not enabled for this key") }}
			</div></template
		>
	</section>
</template>
