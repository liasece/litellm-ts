<script setup lang="ts">
import { computed } from "vue";
import { t } from "@/features/platform/i18n/Locale";
import type { LogEntry } from "../../support/LogsModels";
import { fallbackTimingView, formatAttemptTime } from "../../logic/LogDetailsFallbackTimingLogic";
import LogDetailsCollapseComponent from "./LogDetailsCollapseComponent.vue";
const props = defineProps<{ log: LogEntry; loading: boolean }>();
const timing = computed(() => fallbackTimingView(props.log));
const hasFallback = computed(() => {
	const metadata = props.log.metadata;
	return (
		(Array.isArray(metadata?.routing_trace) && metadata.routing_trace.length > 0) ||
		(Array.isArray(metadata?.fallback_models) && metadata.fallback_models.length > 1)
	);
});
</script>
<template>
	<LogDetailsCollapseComponent
		v-if="timing"
		class="ld-timing ld-collapse-slot"
		:key="log.request_id"
		:label="t('Fallback timing')"
		:default-open="timing.expanded"
	>
		<template #label>
			<div class="timing-title">
				<h3>{{ timing.overhead === null ? t("Upstream attempts") : t("Added time to first token") }}</h3>
				<strong v-if="timing.overhead !== null">{{ formatAttemptTime(timing.overhead) }}</strong>
				<span v-if="timing.share !== null && timing.ttft !== null">{{
					t("{share}% of {total} TTFT", { share: timing.share, total: formatAttemptTime(timing.ttft) })
				}}</span>
			</div>
		</template>
		<div class="timing-content">
			<p v-if="timing.overhead !== null">
				{{
					t(
						"From the first upstream call to the start of the call that delivered the first output, including retries and backoff.",
					)
				}}
			</p>
			<table class="timing-attempts" :aria-label="t('Upstream attempts')">
				<thead>
					<tr>
						<th>{{ t("Upstream") }}</th>
						<th>{{ t("Result") }}</th>
						<th>{{ t("Start offset") }}</th>
						<th>{{ t("Time to headers") }}</th>
						<th>{{ t("Elapsed") }}</th>
						<th aria-hidden="true">{{ t("Timeline") }}</th>
					</tr>
				</thead>
				<tbody>
					<template v-for="(attempt, index) in timing.attempts" :key="index">
						<tr v-if="index === 1 && timing.truncated">
							<td class="timing-gap" colspan="6">{{ t("Some intermediate attempts were omitted.") }}</td>
						</tr>
						<tr :class="'timing-' + attempt.tone">
							<th scope="row" class="timing-model">{{ attempt.model }}</th>
							<td class="timing-result">
								{{ attempt.result }}<template v-if="attempt.status != null"> · {{ attempt.status }}</template>
							</td>
							<td :data-label="t('Start offset')">{{ attempt.start }}</td>
							<td :data-label="t('Time to headers')">{{ attempt.headers ?? "—" }}</td>
							<td :data-label="t('Elapsed')">{{ attempt.duration ?? "—" }}</td>
							<td aria-hidden="true">
								<div class="timing-track">
									<span v-if="attempt.width" :style="{ left: attempt.left + '%', width: attempt.width + '%' }"></span>
								</div>
							</td>
						</tr>
					</template>
				</tbody>
			</table>
			<p>
				{{ t("Start times are relative to request arrival. Header waits are included in duration.") }}
				<template v-if="timing.postContent">{{
					t("The first output arrived before the switch. Later attempts did not add to TTFT.")
				}}</template>
				<template v-else-if="timing.overhead !== null">{{ t("The successful attempt ends at the first output.") }}</template>
			</p>
		</div>
	</LogDetailsCollapseComponent>
	<div v-else-if="!loading && hasFallback" class="timing-missing">{{ t("Fallback timing was not recorded.") }}</div>
</template>
<style scoped>
.ld-timing {
	container-type: inline-size;
}
.timing-title {
	display: flex;
	align-items: baseline;
	flex-wrap: wrap;
	gap: 3px 10px;
}
.timing-title strong {
	font-size: 19px;
	line-height: 1.2;
	color: #a14c07;
	font-variant-numeric: tabular-nums;
}
.timing-title span,
.timing-content p,
.timing-missing {
	font-size: 12px;
	color: #52647a;
}
.timing-content {
	display: grid;
	gap: 8px;
}
.timing-content p {
	margin: 0;
}
.timing-attempts {
	width: 100%;
	border-collapse: collapse;
	font-size: 13px;
	font-variant-numeric: tabular-nums;
	line-height: 1.4;
	color: #29364b;
}
.timing-attempts th,
.timing-attempts td {
	text-align: right;
	padding: 6px;
	white-space: nowrap;
}
.timing-attempts th:first-child,
.timing-attempts td:nth-child(2),
.timing-attempts th:nth-child(2) {
	text-align: left;
}
.timing-attempts thead {
	background: #f6f8fb;
}
.timing-attempts thead th:last-child {
	text-align: left;
}
.timing-attempts thead th {
	font-weight: 500;
	font-size: 12px;
	color: #52647a;
}
.timing-attempts tbody tr {
	border-bottom: 1px solid #eff2f6;
}
.timing-attempts .timing-model {
	white-space: normal;
	overflow-wrap: anywhere;
	min-width: 100px;
	width: 33%;
	font-weight: 500;
}
.timing-attempts .timing-gap {
	color: #64748b;
	text-align: center;
	background: #f8fafc;
	white-space: normal;
}
.timing-result {
	color: var(--timing-color);
	font-weight: 500;
}
.timing-success {
	--timing-color: #047857;
}
.timing-failure {
	--timing-color: #b42318;
}
.timing-backoff {
	--timing-color: #a14c07;
}
.timing-aborted,
.timing-skipped {
	--timing-color: #64748b;
	color: #64748b;
}
.timing-track {
	position: relative;
	height: 6px;
	background: #edf1f5;
	border-radius: 3px;
	min-width: 105px;
	overflow: hidden;
}
.timing-track span {
	position: absolute;
	background: var(--timing-color);
	height: 100%;
	border-radius: 3px;
	min-width: 1px;
}
@container (max-width:820px) {
	.timing-attempts,
	.timing-attempts tbody {
		display: block;
		min-width: 0;
	}
	.timing-attempts thead {
		display: none;
	}
	.timing-attempts tr {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		align-items: center;
		gap: 4px 8px;
		padding: 7px 0;
	}
	.timing-attempts th,
	.timing-attempts td {
		padding: 0;
		text-align: left;
		min-width: 0;
		white-space: normal;
	}
	.timing-attempts .timing-model {
		grid-column: span 2;
		width: auto;
		min-width: 0;
	}
	.timing-attempts .timing-result {
		text-align: right;
		overflow-wrap: anywhere;
	}
	.timing-attempts td:last-child {
		grid-column: 1/-1;
	}
	.timing-attempts td[data-label]::before {
		content: attr(data-label);
		display: block;
		color: #64748b;
		font-size: 11px;
	}
}
</style>
