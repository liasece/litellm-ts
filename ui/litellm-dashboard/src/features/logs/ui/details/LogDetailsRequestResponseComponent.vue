<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import type { LogEntry } from "../../support/LogsModels";
import { asRecord } from "../../logic/PrettyMessagesBlocksLogic";
import type { UpstreamErrorBody } from "../../logic/LogDetailsUpstreamErrorsLogic";
import LogDetailsUpstreamBodiesComponent from "./LogDetailsUpstreamBodiesComponent.vue";
import { type DownstreamView, downstreamRequest, upstreamRequest, hasResponse } from "../../logic/LogDetailsDisplayLogic";
import UiTabs from "../../../platform/ui/UiTabs.vue";
import UiButton from "../../../platform/ui/UiButton.vue";
import UiAlert from "../../../platform/ui/UiAlert.vue";
import LogDetailsCollapseComponent from "./LogDetailsCollapseComponent.vue";
import LogDetailsJsonTabsComponent from "./LogDetailsJsonTabsComponent.vue";
import LogDetailsDiffComponent from "./LogDetailsDiffComponent.vue";
import PrettyMessagesComponent from "./PrettyMessagesComponent.vue";
const props = defineProps<{
	log: LogEntry;
	downstream: DownstreamView;
	upstreamBodies: readonly UpstreamErrorBody[];
	upstreamLogsEnabled?: boolean;
}>();
defineEmits<{ "open-settings": [] }>();
const source = ref("downstream"),
	view = ref("pretty"),
	activeTab = ref("request");
let lastProxy: unknown = Symbol(),
	lastMessages: unknown = Symbol(),
	lastRaw: unknown,
	lastRecorded: unknown;
const raw = computed(() => {
	const proxy = props.log.proxy_server_request,
		messages = props.log.messages;
	if (proxy !== lastProxy || messages !== lastMessages) {
		lastProxy = proxy;
		lastMessages = messages;
		lastRaw = downstreamRequest(proxy, messages, true);
		lastRecorded = downstreamRequest(proxy, messages, false);
	}
	return { raw: lastRaw, recorded: lastRecorded };
});
const upstream = computed(() => upstreamRequest(props.log.proxy_server_request, props.log.messages));
const responsePresent = computed(() => hasResponse(props.downstream.response));
const hasUpstream = computed(() => Boolean(upstream.value.request || upstream.value.response));
const tabs = computed(() => [
	{ key: "downstream", label: t("Downstream") },
	{ key: "upstream", label: t("Upstream") },
	...(raw.value.recorded && upstream.value.request ? [{ key: "diff", label: t("Diff") }] : []),
]);
const metrics = computed(() => {
	const prompt = props.log.prompt_tokens || 0,
		completion = props.log.completion_tokens || 0,
		total = prompt + completion,
		spend = props.log.spend ?? 0,
		costs = asRecord(props.log.metadata?.cost_breakdown);
	const useCosts = typeof costs?.input_cost === "number" && typeof costs?.output_cost === "number";
	return {
		prompt_tokens: prompt,
		completion_tokens: completion,
		input_cost: useCosts ? Number(costs.input_cost) : total > 0 ? (spend * prompt) / total : 0,
		output_cost: useCosts ? Number(costs.output_cost) : total > 0 ? (spend * completion) / total : 0,
	};
});
</script>
<template>
	<LogDetailsCollapseComponent class="ld-collapse-slot" :label="t('Request & Response')" default-open
		><template #label
			><div class="ld-request-heading">
				<h3>{{ t("Request & Response") }}</h3>
				<div
					v-if="source === 'downstream'"
					class="ld-radio-group"
					role="group"
					:aria-label="t('Request response view')"
					@click.stop
				>
					<button
						v-for="mode in ['pretty', 'json']"
						:key="mode"
						type="button"
						:class="{ 'ld-radio--active': view === mode }"
						:aria-pressed="view === mode"
						@click="view = mode"
					>
						{{ mode === "pretty" ? t("Pretty") : "JSON" }}
					</button>
				</div>
			</div></template
		>
		<UiTabs v-model="source" :items="tabs" />
		<template v-if="source === 'downstream'"
			><PrettyMessagesComponent
				v-if="view === 'pretty'"
				:request="raw.raw"
				:meta-request="upstream.request"
				:response="downstream.response"
				:error-text="downstream.errorText"
				:metrics="metrics"
			/>
			<LogDetailsJsonTabsComponent
				v-else
				v-model="activeTab"
				:request="raw.raw"
				:response="downstream.response"
				:has-response="responsePresent"
			/>
			<div v-if="view === 'json' && activeTab === 'response' && downstream.separateErrorFrame" class="ld-error-raw">
				<strong>{{ t("Downstream error") }}</strong>
				<pre>{{ downstream.errorText }}</pre>
			</div>
		</template>
		<template v-else-if="source === 'upstream'">
			<LogDetailsUpstreamBodiesComponent class="ld-error-raw-slot" :bodies="upstreamBodies" expanded />
			<template v-if="hasUpstream || !upstreamBodies.length">
				<LogDetailsJsonTabsComponent
					v-if="hasUpstream"
					v-model="activeTab"
					:request="upstream.request"
					:response="upstream.response"
					:has-response="Boolean(upstream.response)"
				/><UiAlert
					v-else-if="upstreamLogsEnabled === true"
					type="info"
					:title="t('This request has no recorded upstream details')"
					>{{
						t(
							"Upstream log details are already enabled, so new requests record the provider exchange. This entry has none: it was written before that setting was turned on, or the provider call never completed. Check the matching audit entry for the provider response.",
						)
					}}</UiAlert
				><UiAlert v-else type="info" :title="t('Upstream request and response details are not available')"
					><template v-if="upstreamLogsEnabled === false"
						>{{ t("Enable upstream log details in Spend Logs Settings to record future provider exchanges.") }}
						<UiButton variant="link" style="margin-left: 4px" @click="$emit('open-settings')">{{
							t("Open settings")
						}}</UiButton></template
					><template v-else>{{
						t("Upstream request and response details were not recorded for this exchange.")
					}}</template></UiAlert
				></template
			></template
		>
		<LogDetailsDiffComponent
			v-else-if="source === 'diff'"
			:downstream-request="raw.recorded"
			:upstream-request="upstream.request"
			:downstream-response="downstream.response"
			:upstream-response="asRecord(upstream.response)?.body ?? null"
		/>
	</LogDetailsCollapseComponent>
</template>
