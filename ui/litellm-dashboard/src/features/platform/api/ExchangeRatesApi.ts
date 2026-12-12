import { ExchangeRateError, parseExchangeRates, validateSource, type ExchangeRates } from "../support/PriceDisplaySupport";

export async function fetchExchangeRates(source: string, request: typeof fetch = globalThis.fetch): Promise<ExchangeRates> {
	validateSource(source);
	let response: Response;
	try {
		response = await request(source, {
			credentials: "omit",
			referrerPolicy: "no-referrer",
			signal: AbortSignal.timeout(10000),
		});
	} catch {
		throw new ExchangeRateError("The exchange rate request timed out or failed. Check the source URL and cross-origin permissions.");
	}
	if (!response.ok) throw new ExchangeRateError("Exchange rate request failed (HTTP {status}).", { status: response.status });
	return parseExchangeRates(await response.json(), source);
}
