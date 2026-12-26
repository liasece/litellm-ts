<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiDrawer from "../../../../platform/ui/UiDrawer.vue";
import type { SessionGroupRef } from "../../../support/LogsModels";
import type { SessionTimelineEvent } from "../../../support/SessionTimelineModels";
import SessionTimelinePanelComponent from "./SessionTimelinePanelComponent.vue";

defineProps<{ open: boolean; sessionGroup: SessionGroupRef; teamId?: string }>();
defineEmits<{ close: []; "open-log": [event: SessionTimelineEvent] }>();
</script>
<template>
	<UiDrawer
		:open="open"
		width="min(1100px, calc(100vw - 32px))"
		flush
		class="session-simulation-drawer"
		:title="t('Session simulation')"
		@close="$emit('close')"
		><template #title
			><span class="session-simulation-title">{{ t("Session simulation") }}</span
			><span class="session-simulation-id">{{ sessionGroup.id }}</span></template
		>
		<SessionTimelinePanelComponent :open="open" :session-group="sessionGroup" :team-id="teamId" @open-log="$emit('open-log', $event)" />
	</UiDrawer>
</template>
