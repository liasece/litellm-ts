import { readonly, shallowReactive } from "vue";
import { sessionSignal } from "../../gateway/data/SessionScope";
import { t } from "@/features/platform/i18n/Locale";
import { z } from "zod";
import { queryRoutableModels } from "../../models/data/ModelQueries";
import type { PlaygroundModel } from "../support/PlaygroundModels";
import { asRecord } from "../logic/PlaygroundValueLogic";
import { applicationApi } from "../../application/data/ApplicationData";

const model = z.object({ model_name: z.string(), mode: z.string().optional(), type: z.enum(["model", "alias"]).optional() });
const options = {
	models: (signal?: AbortSignal): Promise<PlaygroundModel[]> =>
		queryRoutableModels(signal).then((value) =>
			z
				.array(model)
				.parse(Array.isArray(value) ? value : (asRecord(value)?.data ?? []))
				.map((item) => ({ model_group: item.model_name, mode: item.mode, type: item.type })),
		),
	settings: applicationApi.proxySettings,
};

/** Chat and comparison mount together. They share the catalog until the final reader leaves. */
const catalogs = new WeakMap<AbortSignal, ReturnType<typeof createCatalog>>();
export function createPlaygroundCatalogData() {
	const owner = sessionSignal();
	const catalog = catalogs.get(owner) ?? createCatalog(owner);
	catalogs.set(owner, catalog);
	catalog.readers++;
	let released = false;
	return {
		state: catalog.state,
		load: () => (released ? Promise.resolve() : catalog.load()),
		dispose() {
			if (released) return;
			released = true;
			if (--catalog.readers === 0) catalog.dispose();
		},
	};
}
function createCatalog(owner: AbortSignal) {
	const state = shallowReactive({
		loading: false,
		models: [] as PlaygroundModel[],
		settings: {} as Record<string, unknown>,
		error: null as string | null,
	});
	let controller: AbortController | undefined,
		generation = 0,
		pending: Promise<void> | null = null;
	owner.addEventListener("abort", dispose, { once: true });
	let disposed = false;
	async function load() {
		if (disposed) return;
		if (pending) return pending;
		controller = new AbortController();
		const signal = controller.signal,
			current = ++generation;
		state.loading = true;
		state.error = null;
		const request = (async () => {
			const result = await Promise.allSettled([options.models(signal), options.settings(signal)]);
			if (current !== generation || signal.aborted) return;
			if (result[0].status === "fulfilled") state.models = result[0].value;
			else state.error = result[0].reason instanceof Error ? result[0].reason.message : t("Failed to fetch models");
			if (result[1].status === "fulfilled") state.settings = result[1].value;
		})().finally(() => {
			if (current === generation) {
				state.loading = false;
				controller = undefined;
			}
			if (pending === request) pending = null;
		});
		pending = request;
		return request;
	}
	function dispose() {
		if (disposed) return;
		disposed = true;
		catalogs.delete(owner);
		owner.removeEventListener("abort", dispose);
		state.loading = false;
		state.models = [];
		state.settings = {};
		state.error = null;
		generation++;
		controller?.abort();
		pending = null;
	}
	return { state: readonly(state), load, dispose, readers: 0 };
}
