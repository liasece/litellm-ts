<script setup lang="ts">
import { t, type Message } from "@/features/platform/i18n/Locale";
import { computed, onMounted, ref, shallowRef } from "vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import { ExchangeRateError, usePriceDisplayStore, DEFAULT_PRICE_SETTINGS } from "../../formatting/stores/PriceDisplayStore";
import { fetchExchangeRates } from "../../formatting/data/ExchangeRatesData";
const store = usePriceDisplayStore(),
	source = ref(store.state.settings.source),
	result = shallowRef<Message | ExchangeRateError | null>(null),
	message = computed(() =>
		result.value instanceof ExchangeRateError ? t(result.value.reason, result.value.values) : result.value ? t(result.value) : "",
	),
	saving = ref(false);
onMounted(() => void store.ensureRates());
const currencies = computed(() =>
	[
		...new Set([
			"USD",
			"CNY",
			"EUR",
			"GBP",
			"JPY",
			"HKD",
			"SGD",
			...Object.keys(store.state.exchange?.rates || {}),
			store.state.settings.currency,
		]),
	]
		.filter(Boolean)
		.sort()
		.map((value) => ({ label: value, value })),
);
function currency(value: unknown) {
	try {
		store.save({ ...store.state.settings, currency: String(value ?? "USD") });
		result.value = null;
	} catch {
		result.value = "Could not save display settings.";
	}
}
async function save() {
	saving.value = true;
	result.value = null;
	try {
		const rates = await fetchExchangeRates(source.value);
		store.save({ ...store.state.settings, source: source.value });
		store.state.exchange = rates;
		result.value = "Exchange rate source verified and saved.";
	} catch (error) {
		result.value = error instanceof ExchangeRateError ? error : "Could not save the exchange rate source.";
	} finally {
		saving.value = false;
	}
}
const example = JSON.stringify({ base: "USD", date: "YYYY-MM-DD", rates: { CNY: 7.0 } });
</script>
<template>
	<div class="admin-price-display">
		<header>
			<h2>{{ t("Price display") }}</h2>
			<p>
				{{
					t(
						"The selected currency applies to displayed amounts only. Billing, budgets, sorting, stored values and amount inputs stay in USD. This browser saves your preference.",
					)
				}}
			</p>
		</header>
		<div class="admin-price-currency">
			<span>{{ t("Display currency") }}</span
			><UiSelect
				:model-value="store.state.settings.currency"
				:options="currencies"
				searchable
				:aria-label="t('Display currency')"
				@update:model-value="currency"
			/>
		</div>
		<div>
			<label for="exchange-source" class="admin-price-label">{{ t("Exchange rate source") }}</label
			><UiInput id="exchange-source" :disabled="saving" v-model="source" :aria-label="t('Exchange rate source')" />
			<div class="admin-secondary">
				{{
					t(
						"The default source uses daily Frankfurter / ECB reference rates. A custom HTTPS source must allow cross-origin requests and use USD as the base currency. The browser sends no login credentials.",
					)
				}}
				<details>
					<summary>{{ t("Supported response formats") }}</summary>
					{{ t("Frankfurter v2 array or an object in this format") }}
					<code>{{ example }}</code>
				</details>
			</div>
			<div class="admin-price-actions">
				<UiButton variant="primary" :loading="saving" @click="save">{{ t("Verify and save source") }}</UiButton
				><UiButton :disabled="saving || source === DEFAULT_PRICE_SETTINGS.source" @click="source = DEFAULT_PRICE_SETTINGS.source">{{
					t("Restore default URL")
				}}</UiButton>
			</div>
		</div>
		<p v-if="store.state.exchange">
			{{ t("Rate date") }} {{ store.state.exchange.date }} {{ t("· Rates refresh hourly and expire after 10 days.") }}
		</p>
		<UiAlert
			v-if="store.state.loadFailed"
			type="warning"
			:show-icon="false"
			:title="t('Could not load exchange rates. Amounts with missing rates will be hidden.')"
		/><UiAlert
			v-if="message"
			:type="result === 'Exchange rate source verified and saved.' ? 'success' : 'error'"
			:show-icon="false"
			:title="message"
		/>
	</div>
</template>
