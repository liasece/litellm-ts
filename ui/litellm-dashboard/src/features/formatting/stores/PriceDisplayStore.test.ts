import { expect, it, vi } from "vitest";
import { createPriceDisplayStore } from "./PriceDisplayStore";

it("skips the rate service for USD, then shares the first lookup between currency selection and a model override", async () => {
	const fetchRates = vi.fn(async (source: string) => ({
		source,
		fetchedAt: Date.now(),
		date: new Date().toISOString(),
		rates: { USD: 1, CNY: 7 },
	}));
	const store = createPriceDisplayStore({ fetchRates });
	await store.initialize();
	expect(store.format(1, 2)).toBe("$1.00");
	expect(fetchRates).not.toHaveBeenCalled();
	store.save({ ...store.state.settings, modelCurrencies: { demo: "CNY" } });
	await store.ensureRates();
	expect(fetchRates).toHaveBeenCalledTimes(1);
	expect(store.format(1, 2, "demo")).toBe("CNY 7.00");
	expect(store.format(1, 2)).toBe("$1.00");
	store.dispose();
});
