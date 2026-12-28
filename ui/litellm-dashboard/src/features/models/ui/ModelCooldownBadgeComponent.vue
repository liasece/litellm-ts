<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, inject } from "vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import { cooldownDeadlineForSnapshot, formatCooldownDuration } from "../logic/ModelCooldownLogic";
import { useModelCooldownClock } from "../stores/ModelCooldownClock";
import { modelCooldownKey } from "../stores/ModelCooldownStore";
import type { ModelCooldown } from "../support/ModelModels";

const props = defineProps<{ cooldown: ModelCooldown; compact?: boolean; readonly?: boolean }>();
const store = inject(modelCooldownKey);
const now = useModelCooldownClock();
const deadline = computed(() => cooldownDeadlineForSnapshot(props.cooldown));
const label = computed(() => formatCooldownDuration(deadline.value - now.value));
const pending = computed(() => store?.pending.has(props.cooldown.deployment_id));
const clearLabel = computed(() => t("Clear cooldown for {deployment}", { deployment: props.cooldown.deployment_id }));
const title = computed(() =>
	t("{deployment} · Cooldown {duration} · {remaining} remaining", {
		deployment: props.cooldown.deployment_id,
		duration: formatCooldownDuration(props.cooldown.duration_ms) ?? "0s",
		remaining: label.value ?? "0s",
	}),
);
</script>
<template>
	<span
		v-if="label"
		class="model-badge model-badge--red model-cooldown"
		:class="{ 'model-cooldown--compact': compact }"
		data-testid="model-cooldown"
		:title="title"
		:aria-label="title"
	>
		<span v-if="!compact">{{ t("Cooldown") }}</span>
		<span>{{ label }}</span>
		<button
			v-if="!readonly && store?.allowed.value"
			type="button"
			class="model-cooldown-clear"
			:title="clearLabel"
			:aria-label="clearLabel"
			:disabled="pending"
			@click.stop="store.clear(cooldown)"
		>
			<UiIcon name="CloseOutlined" :size="12" />
		</button>
	</span>
	<span v-else-if="!compact" class="model-muted" data-testid="model-cooldown-empty">-</span>
</template>
