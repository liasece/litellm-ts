<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import AccessFieldComponent from "./AccessFieldComponent.vue";
import AccessModelOverflowComponent from "./AccessModelOverflowComponent.vue";
import { organizationFields, budgetDurationOptions } from "../support/TeamFields";
import type { AccessCatalog, AccessRecord } from "../support/AccessModels";
const draft = defineModel<AccessRecord>({ required: true });
defineProps<{ catalog: AccessCatalog; editing?: boolean; errors?: Record<string, string> }>();
</script>
<template>
	<div>
		<AccessFieldComponent
			v-for="field in organizationFields"
			:key="field.name"
			v-model="draft[field.name]"
			:name="'organization-' + field.name"
			:label="field.label"
			:type="field.type"
			:required="field.required"
			:step="field.step"
			:placeholder="
				field.placeholder ||
				(!editing
					? field.type === 'number'
						? t('Enter a numerical value')
						: field.name === 'organization_alias'
							? 'Type...'
							: field.name === 'models'
								? t('Select Models')
								: undefined
					: undefined)
			"
			:input-appearance="field.type === 'number' || field.name === 'organization_alias' ? 'tremor' : 'antd'"
			:options="
				field.name === 'models'
					? [
							{ value: 'all-proxy-models', label: t('All Proxy Models') },
							{ value: 'no-default-models', label: t('No Default Models') },
							...catalog.models,
						]
					: budgetDurationOptions
			"
			:multiple="field.name === 'models'"
			:max-tag-count="field.name === 'models' ? 'responsive' : undefined"
			:error="errors?.[field.name]"
			:horizontal="!editing"
			><template v-if="field.name === 'models'" #overflow="{ options: omitted, count }"
				><AccessModelOverflowComponent :options="omitted" :count="count" /></template></AccessFieldComponent
		><AccessFieldComponent
			v-model="draft.metadata"
			name="organization-metadata"
			:label="t('Metadata')"
			type="textarea"
			:horizontal="!editing"
			:error="errors?.metadata"
		/>
	</div>
</template>
