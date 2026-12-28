<script setup lang="ts">
import { computed, inject } from "vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { modelCooldownKey } from "../stores/ModelCooldownStore";
import ModelCooldownBadge from "./ModelCooldownBadgeComponent.vue";

const props = defineProps<{ model: string; truncate?: boolean; intermediate?: boolean }>();
const store = inject(modelCooldownKey);
const cooldowns = computed(() => (props.intermediate ? undefined : store?.routes.value.get(props.model)));
</script>
<template>
	<span class="model-route-name">
		<ModelName :model="model" :size="14" :truncate="truncate"
			><template v-if="$slots.default" #default><slot /></template
		></ModelName>
		<ModelCooldownBadge v-for="item in cooldowns" :key="item.deployment_id" :cooldown="item" compact />
	</span>
</template>
