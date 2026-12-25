import { ZodError } from "zod";
import { t } from "../../platform/i18n/Locale";
import { cancelled } from "../../platform/data/QueryScope";
import { getApiBaseUrl } from "../../platform/support/ApiEnvironmentSupport";
import { HttpApiError } from "../../platform/support/HttpApiErrorSupport";
import { dashboardFetch, deriveErrorMessage } from "../../platform/transport/HttpTransport";

import { scope } from "./SessionScope";
/** One mutation can affect many list/detail projections. Keep unrelated reads independent. */
function family(path: string): string {
	const section = path
		.split("?")[0]
		.replace(/^\/v\d+\//, "/")
		.split("/")[1];
	switch (section) {
		case "organization":
		case "team":
		case "user":
		case "key":
		case "customer":
			return "access";
		case "model":
		case "models":
		case "model_group":
		case "credentials":
		case "router":
		case "config":
		case "get":
		case "update":
		case "schedule":
		case "builtin-capabilities":
		case "codex-api":
		case "health":
		case "sso":
			return "configuration";
		case "provider":
		case "subscriptions":
			return "subscriptions";
		default:
			return section;
	}
}
export const configurationVersion = () => scope.version("configuration");

async function payload(url: string, init: RequestInit): Promise<unknown> {
	const response = await dashboardFetch(url, init);
	const value: unknown = response.status === 204 ? undefined : await response.json().catch(() => undefined);
	if (!response.ok) throw new HttpApiError(deriveErrorMessage(value), response.status);
	return value;
}

/** Only resource data modules can use the gateway transport. Never retry commands or cache credentials. */
export async function requestJson<T = unknown>(path: string, init: RequestInit = {}, parse?: (raw: unknown) => T): Promise<T> {
	const url = path === "/litellm/.well-known/litellm-ui-config" ? path : getApiBaseUrl() + (path.startsWith("/") ? path : "/" + path);
	const resource = family(path);
	const headers = new Headers(init.headers);
	if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
	if (init.signal?.aborted) throw cancelled();
	const lifetime = scope.signal();
	const method = (init.method ?? "GET").toUpperCase();
	const version = scope.version(resource);
	const read = method === "GET";
	let raw: unknown;
	if (read) {
		const [address, query] = url.split("?", 2);
		const params = new URLSearchParams(query);
		params.sort();
		const key = JSON.stringify([address, params.toString(), [...headers.entries()]]);
		raw = await scope.read(resource, key, (signal) => payload(url, { ...init, headers, signal }), init.signal);
	} else {
		// A lost command response does not mean the server rolled back. Invalidate old reads
		// even on cancellation, but never invalidate the next signed-in user's data.
		try {
			raw = await payload(url, { ...init, headers, signal: init.signal ? AbortSignal.any([init.signal, lifetime]) : lifetime });
		} catch (error) {
			if (lifetime.aborted || init.signal?.aborted) throw cancelled();
			throw error;
		} finally {
			if (!lifetime.aborted && path !== "/spend/logs/ui/batch") scope.invalidate(resource);
		}
	}
	if (lifetime.aborted || init.signal?.aborted || (read && version !== scope.version(resource))) throw cancelled();
	try {
		return parse ? parse(raw) : (raw as T);
	} catch (error) {
		// A validation issue may contain server-provided field names and values. Do not render it as a notification.
		if (error instanceof ZodError) throw new HttpApiError(t("Unexpected response from the gateway. Please retry."), 502);
		throw error;
	}
}
