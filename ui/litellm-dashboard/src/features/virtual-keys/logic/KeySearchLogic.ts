import type { KeyFilters } from "../support/VirtualKeyModels";

/** /key/list uses query parameters. Convert pasted keys locally before they can enter state, URLs or filter chips. */
export async function safeKeySearch(value: string): Promise<string> {
	const term = value.trim();
	if (!/^sk-/i.test(term)) return term;
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(term));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function keySearchFilters(filters: KeyFilters, term: string): KeyFilters {
	const next = { ...filters, hash: "", alias: "" };
	if (/^[a-f0-9]{64}$/i.test(term)) next.hash = term.toLowerCase();
	else next.alias = term;
	return next;
}

export function keySearchDraft(filters: KeyFilters): string {
	return filters.hash || filters.alias;
}
