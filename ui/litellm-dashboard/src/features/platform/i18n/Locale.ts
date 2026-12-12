import { readonly, shallowRef } from "vue";
import common from "./common.json";
import models from "./models.json";
import access from "./access.json";
import metrics from "./metrics.json";
import settings from "./settings.json";

const messages = { ...common, ...models, ...access, ...metrics, ...settings };
export type Message = keyof typeof messages;
export type Locale = "zh-CN" | "en-US";
const preference = "litellm.dashboard.locale";

export function resolveLocale(saved: string | null, languages: readonly string[]): Locale {
	if (saved === "zh-CN" || saved === "en-US") return saved;
	for (const language of languages) {
		const base = language.toLowerCase().split("-")[0];
		if (base === "zh") return "zh-CN";
		if (base === "en") return "en-US";
	}
	return "en-US";
}

function initialLocale(): Locale {
	if (typeof window === "undefined") return "en-US";
	let saved = null;
	try {
		saved = window.localStorage.getItem(preference);
	} catch {
		// Private browsing may deny storage even when the browser exposes it.
	}
	return resolveLocale(saved, window.navigator.languages ?? [window.navigator.language]);
}

const selected = shallowRef(initialLocale());
export const locale = readonly(selected);

export function setLocale(language: Locale) {
	selected.value = language;
	try {
		window.localStorage.setItem(preference, language);
	} catch {
		// The choice still applies to this tab.
	}
}

/** Keep a navigation search valid when the user switches languages. */
export function messageMatches(message: Message, query: string): boolean {
	return message.toLowerCase().includes(query) || messages[message].toLowerCase().includes(query);
}

// Only authored messages are keys. Interpolated identifiers and upstream text pass through verbatim.
export function t(message: Message, values?: Readonly<Record<string, string | number>>): string {
	const text = selected.value === "zh-CN" ? messages[message] : message;
	return values ? text.replace(/\{(\w+)\}/g, (token, name: string) => String(values[name] ?? token)) : text;
}
