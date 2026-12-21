<script setup lang="ts">
defineProps<{ title: string }>();
</script>

<template>
	<header class="ui-page-header">
		<div class="ui-page-header__content">
			<h1 class="ui-page-header__title">{{ title }}</h1>
			<p v-if="$slots.description" class="ui-page-header__description"><slot name="description" /></p>
			<slot />
		</div>
		<div v-if="$slots.actions" class="ui-page-header__actions"><slot name="actions" /></div>
	</header>
</template>
