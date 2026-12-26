import { afterEach, expect, it, vi } from "vitest";
import { createCliProxyStore } from "./CliProxyStore";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it.each(["subscriptions", "runtime"] as const)(
	"reveals %s accounts before status settles, and reads logs only for runtime",
	async (view) => {
		vi.useFakeTimers();
		const requests: URL[] = [];
		vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
			const url = new URL(input, "https://example.invalid");
			requests.push(url);
			if (url.pathname.endsWith("/subscriptions/status"))
				return new Promise<Response>((_, reject) =>
					init.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError"))),
				);
			return Promise.resolve(
				Response.json(url.pathname.endsWith("/subscriptions/logs") ? { entries: [], cursor: 12 } : { data: [], total: 0 }),
			);
		});
		const store = createCliProxyStore(view);
		try {
			store.start();
			await vi.advanceTimersByTimeAsync(0);
			expect(store.state.loading).toBe(false);
			await vi.advanceTimersByTimeAsync(2000);
			const logs = requests.filter((url) => url.pathname.endsWith("/subscriptions/logs"));
			expect(logs.map((url) => url.searchParams.get("after"))).toEqual(view === "runtime" ? [null, "12"] : []);
		} finally {
			store.dispose();
		}
	},
);
