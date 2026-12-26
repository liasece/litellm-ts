import { inject, reactive, type InjectionKey } from "vue";
import { fetchExchangeRates } from "../data/ExchangeRatesData";
import {
	DEFAULT_PRICE_SETTINGS,
	formatPrice,
	validateSource,
	type ExchangeRates,
	type ModelPriceIdentity,
	type PriceDisplaySettings,
} from "../logic/PriceDisplayLogic";

export * from "../logic/PriceDisplayLogic";

const STORAGE_KEY = "litellm-price-display-v1";
const REFRESH_INTERVAL = 3600000;
export interface PriceDisplayState {
	settings: PriceDisplaySettings;
	exchange: ExchangeRates | null;
	loadFailed: boolean;
	initialized: boolean;
	loading: boolean;
}

function readSettings(storage?: Pick<Storage, "getItem">): PriceDisplaySettings {
	try {
		const parsed: unknown = JSON.parse(storage?.getItem(STORAGE_KEY) || "null");
		if (!parsed || typeof parsed !== "object") return { ...DEFAULT_PRICE_SETTINGS, modelCurrencies: {} };
		const settings = parsed as Partial<PriceDisplaySettings>;
		if (
			!settings.currency ||
			!/^[A-Z]{3}$/.test(settings.currency) ||
			!settings.modelCurrencies ||
			typeof settings.modelCurrencies !== "object" ||
			!settings.source
		)
			return { ...DEFAULT_PRICE_SETTINGS, modelCurrencies: {} };
		validateSource(settings.source);
		return {
			currency: settings.currency,
			source: settings.source,
			modelCurrencies: Object.fromEntries(
				Object.entries(settings.modelCurrencies).filter(
					(entry): entry is [string, string] => typeof entry[1] === "string" && /^[A-Z]{3}$/.test(entry[1]),
				),
			),
		};
	} catch {
		return { ...DEFAULT_PRICE_SETTINGS, modelCurrencies: {} };
	}
}

interface PriceDisplayOptions {
	storage?: Pick<Storage, "getItem" | "setItem">;
	fetchRates?: typeof fetchExchangeRates;
}

export function createPriceDisplayStore(options: PriceDisplayOptions = {}) {
	const state = reactive<PriceDisplayState>({
		settings: { ...DEFAULT_PRICE_SETTINGS, modelCurrencies: {} },
		exchange: null,
		loadFailed: false,
		initialized: false,
		loading: false,
	});
	let storage = options.storage;
	let generation = 0;
	let timer: ReturnType<typeof setInterval> | null = null;
	let pending: Promise<void> | null = null;
	let disposed = false;
	let requested = false;
	const fetchRates = options.fetchRates ?? fetchExchangeRates;

	async function refresh(): Promise<void> {
		if (pending) return pending;
		const current = generation;
		const source = state.settings.source;
		state.loading = true;
		const request = (async () => {
			let lastError: unknown;
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					const exchange = await fetchRates(source);
					if (!disposed && generation === current && source === state.settings.source) {
						state.exchange = exchange;
						state.loadFailed = false;
					}
					return;
				} catch (error: unknown) {
					lastError = error;
				}
			}
			if (lastError && !disposed && generation === current && source === state.settings.source) {
				state.exchange = null;
				state.loadFailed = true;
			}
		})().finally(() => {
			if (!disposed && generation === current) state.loading = false;
			if (pending === request) pending = null;
		});
		pending = request;
		return request;
	}
	// USD values need no network access. The two currency pickers also need the list
	// of supported currencies even before a non-USD preference has been selected.
	function ensureRates() {
		if (disposed) return;
		if (!requested && typeof window !== "undefined") timer = setInterval(() => void refresh(), REFRESH_INTERVAL);
		requested = true;
		if (!state.exchange) return refresh();
	}
	function needsConversion() {
		return state.settings.currency !== "USD" || Object.values(state.settings.modelCurrencies).some((currency) => currency !== "USD");
	}
	function sync(event?: StorageEvent): void {
		if (event?.key != null && event.key !== STORAGE_KEY) return;
		const settings = readSettings(storage);
		const changedSource = state.settings.source !== settings.source;
		state.settings = settings;
		if (changedSource) {
			generation++;
			state.exchange = null;
			pending = null;
		}
		if (state.initialized && (requested || needsConversion())) void ensureRates();
	}
	async function initialize(): Promise<void> {
		if (state.initialized) return;
		if (!storage) {
			try {
				storage = typeof window === "undefined" ? undefined : window.localStorage;
			} catch {
				/* Storage can be unavailable. */
			}
		}
		sync();
		state.initialized = true;
		if (typeof window !== "undefined") {
			window.addEventListener("storage", sync);
		}
		if (needsConversion()) await ensureRates();
	}
	function save(settings: PriceDisplaySettings): void {
		validateSource(settings.source);
		const changedSource = state.settings.source !== settings.source;
		state.settings = { ...settings, modelCurrencies: { ...settings.modelCurrencies } };
		state.loadFailed = false;
		storage?.setItem(STORAGE_KEY, JSON.stringify(settings));
		if (changedSource) {
			generation++;
			state.exchange = null;
			pending = null;
		}
		if (state.initialized && (requested || needsConversion())) void ensureRates();
	}
	function format(
		value: number | string | null | undefined,
		decimals: number | "compact" | "significant" = 4,
		model?: ModelPriceIdentity,
	): string {
		return formatPrice(value, state.settings, state.exchange, decimals, model);
	}
	function dispose(): void {
		disposed = true;
		generation++;
		if (timer !== null) clearInterval(timer);
		if (typeof window !== "undefined") window.removeEventListener("storage", sync);
	}
	return { state, initialize, save, refresh, ensureRates, format, dispose };
}

export type PriceDisplayStore = ReturnType<typeof createPriceDisplayStore>;
export const priceDisplayStoreKey: InjectionKey<PriceDisplayStore> = Symbol("PriceDisplayStore");
export function usePriceDisplayStore(): PriceDisplayStore {
	const store = inject(priceDisplayStoreKey);
	if (!store) throw new Error("PriceDisplayStore is not provided");
	return store;
}
export function useMoneyFormatter(): PriceDisplayStore["format"] {
	return usePriceDisplayStore().format;
}
