<script setup lang="ts">
import "./LogsStyles.css";
</script>
<template>
	<div class="logs-card">
		<div class="logs-controls">
			<div class="logs-controls-row" data-testid="logs-controls-row">
				<div class="logs-controls-toolbar"><slot name="toolbar" /></div>
			</div>
		</div>
		<slot />
		<div class="logs-pagination"><slot name="pagination" /></div>
	</div>
</template>
