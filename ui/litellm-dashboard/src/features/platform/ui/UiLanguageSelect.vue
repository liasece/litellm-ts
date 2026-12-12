<script setup lang="ts">
import { locale, setLocale, t } from "../i18n/Locale";
import UiLucideIcon from "./UiLucideIcon.vue";
function change(event: Event) {
	const value = (event.target as HTMLSelectElement).value;
	if (value === "zh-CN" || value === "en-US") setLocale(value);
}
</script>

<template>
	<label class="ui-language-select">
		<UiLucideIcon name="Globe" :size="16" />
		<select :value="locale" :aria-label="t('Language')" @change="change">
			<option value="zh-CN" lang="zh-CN">简体中文</option>
			<option value="en-US" lang="en-US">English</option>
		</select>
		<UiLucideIcon name="ChevronDown" :size="13" />
	</label>
</template>

<style scoped>
.ui-language-select {
	display: inline-flex;
	flex: none;
	align-items: center;
	position: relative;
	border-radius: 8px;
	font: 500 13px/20px var(--ui-font-sans);
	color: var(--ui-text-antd);
}
.ui-language-select:hover {
	background: var(--ui-surface-muted);
}
.ui-language-select select {
	appearance: none;
	cursor: pointer;
	background: transparent;
	color: inherit;
	padding: 7px 25px 7px 32px;
	border-radius: inherit;
}
.ui-language-select svg {
	position: absolute;
	pointer-events: none;
	inset-inline-start: 9px;
}
.ui-language-select svg:last-child {
	inset-inline: auto 7px;
}
@media (max-width: 767px) {
	.ui-language-select select {
		min-height: 40px;
	}
}
</style>
