import { ExchangeRateError, parseExchangeRates, validateSource, type ExchangeRates } from "../support/PriceDisplaySupport";

import { createQueryScope } from "../../platform/data/QueryScope";
const rates = createQueryScope<ExchangeRates>();
export function fetchExchangeRates(source: string): Promise<ExchangeRates> {
	return rates.read("public", source, (signal) => readRates(source, signal));
}
async function readRates(source: string, signal: AbortSignal): Promise<ExchangeRates> {
	validateSource(source);
	let response: Response;
	try {
		response = await globalThis.fetch(source, {
			credentials: "omit",
			referrerPolicy: "no-referrer",
			signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
		});
	} catch {
		throw new ExchangeRateError("The exchange rate request timed out or failed. Check the source URL and cross-origin permissions.");
	}
	if (!response.ok) throw new ExchangeRateError("Exchange rate request failed (HTTP {status}).", { status: response.status });
	return parseExchangeRates(await response.json(), source);
}
