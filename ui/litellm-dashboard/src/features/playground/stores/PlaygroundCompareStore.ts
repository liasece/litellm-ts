import { createPlaygroundSessionData } from "../data/PlaygroundSessionData";
import type { WebUiSessionInfo } from "../../identity/support/IdentityModels";
import { t } from "@/features/platform/i18n/Locale";
import { shallowReactive, watch } from "vue";
import type { ComparisonSettings } from "../support/PlaygroundCompareModels";
import type { PlaygroundAuth, PlaygroundCallbacks, PlaygroundRequest } from "../support/PlaygroundModels";
import { createPlaygroundCatalogData } from "../data/PlaygroundOptionsData";
import { createPlaygroundHistoryStore, type PlaygroundHistoryStore } from "./PlaygroundHistoryStore";
import { sendInference } from "../data/PlaygroundInferenceData";
import { fileDataUrl, readText } from "../logic/PlaygroundStorageLogic";
import { notify } from "../logic/PlaygroundValueLogic";
export interface ComparisonInstance extends ComparisonSettings {
	id: string;
	model: string;
	history: PlaygroundHistoryStore;
	loading: boolean;
	applyAcrossModels: boolean;
	traceId?: string;
}
export function createPlaygroundCompareStore(disabledPersonalKeyCreation = false, session: WebUiSessionInfo | null = null) {
	const data = createPlaygroundSessionData(session, dispose);
	let disposed = false;
	let preparation = 0;
	const catalog = createPlaygroundCatalogData(),
		state = shallowReactive({
			comparisons: [] as ComparisonInstance[],
			source: disabledPersonalKeyCreation ? "custom" : "session",
			apiKey: "",
			input: "",
			file: null as File | null,
			preview: "",
		}),
		controllers = new Map<string, AbortController>(),
		base = readText(data.tab, "customProxyBaseUrl");
	let generation = 0;
	const stopWatching = watch(
		[() => state.source, () => state.apiKey],
		() => {
			generation++;
			preparation++;
			controllers.forEach((controller) => controller.abort());
			controllers.clear();
			state.comparisons = state.comparisons.map((item) => ({ ...item, loading: false, traceId: undefined }));
		},
		{ flush: "sync" },
	);
	function create(id: string = crypto.randomUUID()): ComparisonInstance {
		const index = state.comparisons.length;
		return {
			id,
			model: catalog.state.models[index % Math.max(catalog.state.models.length, 1)]?.model_group ?? "",
			history: createPlaygroundHistoryStore({ simplified: true }),
			loading: false,
			tags: [],
			temperature: 1,
			maxTokens: 2048,
			useAdvancedParams: false,
			applyAcrossModels: false,
		};
	}
	state.comparisons = [create("1"), create("2")];
	function touch() {
		state.comparisons = [...state.comparisons];
	}
	function update(id: string, patch: Partial<ComparisonInstance>, shared: (keyof ComparisonSettings)[] = []) {
		if (patch.model !== undefined) {
			preparation++;
			controllers.get(id)?.abort();
			controllers.delete(id);
			patch = { ...patch, loading: false, traceId: undefined };
		}
		state.comparisons = state.comparisons.map((item) => {
			if (item.id === id) return { ...item, ...patch };
			if (shared.length) {
				const next = { ...item };
				for (const key of shared) {
					if (key === "tags") {
						const value = patch[key];
						if (value) next[key] = [...value];
					} else if (key === "useAdvancedParams") {
						if (patch.useAdvancedParams !== undefined) next.useAdvancedParams = patch.useAdvancedParams;
					} else if (key === "temperature" && patch.temperature !== undefined) next.temperature = patch.temperature;
					else if (key === "maxTokens" && patch.maxTokens !== undefined) next.maxTokens = patch.maxTokens;
				}
				return next;
			}
			return item;
		});
	}
	function settings<K extends keyof ComparisonSettings>(id: string, key: K, value: ComparisonSettings[K]) {
		const item = state.comparisons.find((item) => item.id === id);
		if (!item) return;
		update(id, { [key]: value }, item.applyAcrossModels ? [key] : []);
	}
	function sync(id: string, enabled: boolean) {
		const item = state.comparisons.find((item) => item.id === id);
		if (!item) return;
		update(
			id,
			{
				applyAcrossModels: enabled,
				temperature: item.temperature,
				maxTokens: item.maxTokens,
				tags: [...item.tags],
				useAdvancedParams: item.useAdvancedParams,
			},
			enabled ? ["temperature", "maxTokens", "tags", "useAdvancedParams"] : [],
		);
	}
	function add() {
		if (state.comparisons.length < 3) state.comparisons = [...state.comparisons, create()];
	}
	function remove(id: string) {
		if (state.comparisons.length <= 1) return;
		controllers.get(id)?.abort();
		controllers.delete(id);
		state.comparisons.find((item) => item.id === id)?.history.dispose();
		state.comparisons = state.comparisons.filter((item) => item.id !== id);
	}
	function file(value: File | null) {
		preparation++;
		if (state.preview) URL.revokeObjectURL(state.preview);
		state.file = value;
		state.preview = value ? URL.createObjectURL(value) : "";
	}
	function clear() {
		generation++;
		controllers.forEach((controller) => controller.abort());
		controllers.clear();
		for (const item of state.comparisons) item.history.clear();
		state.comparisons = state.comparisons.map((item) => ({ ...item, loading: false, traceId: undefined }));
		state.input = "";
		file(null);
	}
	const auth = (): PlaygroundAuth =>
		state.source === "session" ? { kind: "session" } : { kind: "virtual-key", apiKey: state.apiKey.trim() };
	async function load() {
		const before = state.comparisons;
		await catalog.load();
		if (disposed) return;
		state.comparisons = state.comparisons.map((item, index) => ({
			...item,
			model: !before.includes(item)
				? item.model
				: item.model || catalog.state.models[index % Math.max(catalog.state.models.length, 1)]?.model_group || "",
		}));
	}
	async function send() {
		if (disposed) return;
		const input = state.input.trim(),
			attachment = state.file;
		if (!input && !attachment) return;
		if (state.source === "custom" && !state.apiKey.trim()) {
			notify("error", t("Please provide a Virtual Key or select Current UI Session"));
			return;
		}
		if (state.comparisons.some((item) => !item.model)) {
			notify("error", t("Select a model before sending a message."));
			return;
		}
		const current = generation,
			attempt = ++preparation;
		let source: string | undefined;
		if (attachment) {
			try {
				source = await fileDataUrl(attachment);
			} catch (error) {
				if (attempt === preparation) notify("error", error instanceof Error ? error.message : String(error));
				return;
			}
			if (current !== generation || attempt !== preparation) return;
		}
		const apiMessage = {
				role: "user",
				content: source
					? [
							{ type: "text", text: input },
							{ type: "image_url", image_url: { url: source } },
						]
					: input,
			},
			display =
				input + (attachment ? " " + (attachment.name.toLowerCase().endsWith(".pdf") ? "[PDF attached]" : "[Image attached]") : "");
		if (state.input.trim() === input) state.input = "";
		file(null);
		const work = state.comparisons.map(async (original) => {
			controllers.get(original.id)?.abort();
			const controller = new AbortController();
			controllers.set(original.id, controller);
			const history = original.history,
				before = history.state.messages.map(({ role, content }) => ({ role, content })),
				traceId = original.traceId ?? crypto.randomUUID();
			history.append({ role: "user", content: display, ...(source ? { imagePreviewUrl: source } : {}) });
			update(original.id, { loading: true, traceId });
			const active = () => generation === current && controllers.get(original.id) === controller && !controller.signal.aborted;
			const callbacks: PlaygroundCallbacks = {
				text: (...args) => {
					if (active()) history.callbacks.text(...args);
				},
				reasoning: (value) => {
					if (active()) history.callbacks.reasoning?.(value);
				},
				timing: (value) => {
					if (active()) history.callbacks.timing?.(value);
				},
				latency: (value) => {
					if (active()) history.callbacks.latency?.(value);
				},
				usage: (value) => {
					if (active()) history.callbacks.usage?.(value);
				},
				search: (value) => {
					if (active()) history.callbacks.search?.(value);
				},
			};
			const request: PlaygroundRequest = {
				endpoint: "chat",
				auth: auth(),
				model: original.model,
				input,
				messages: [...before, apiMessage],
				tags: [...original.tags],
				traceId,
				temperature: original.useAdvancedParams ? original.temperature : undefined,
				maxTokens: original.useAdvancedParams ? original.maxTokens : undefined,
				voice: "alloy",
				audio: null,
				customBaseUrl: base || undefined,
				signal: controller.signal,
			};
			try {
				await sendInference(request, callbacks);
			} catch (error) {
				if (active()) {
					const message = error instanceof Error ? error.message : String(error);
					notify("error", message);
					history.callbacks.text(
						(history.state.messages.at(-1)?.role === "assistant" ? "\n" : "") + "Error fetching response: " + message,
					);
				}
			} finally {
				if (active()) {
					controllers.delete(original.id);
					update(original.id, { loading: false });
				}
			}
		});
		await Promise.allSettled(work);
		touch();
	}
	function dispose() {
		if (disposed) return;
		disposed = true;
		data.dispose();
		stopWatching();
		clear();
		state.comparisons.forEach((item) => item.history.dispose());
		catalog.dispose();
	}
	return { state, catalog, auth, load, add, remove, update, settings, sync, file, clear, send, dispose };
}
export type PlaygroundCompareStore = ReturnType<typeof createPlaygroundCompareStore>;
