import { t } from "@/features/platform/i18n/Locale";
import { reactive } from "vue";
import { builtinCapabilitiesApi, type BuiltinCapabilitiesApi } from "../data/BuiltinCapabilitiesData";
import type { Capabilities, Choice, BuiltinCapabilitiesResponse } from "../support/BuiltinCapabilitiesModels";
import { validateCapabilities } from "../logic/ExecutorChainLogic";
import { builtinCapabilitiesFormValues } from "../logic/BuiltinCapabilitiesFormLogic";
import notificationManager from "../../notifications/logic/NotificationManager";
export function createBuiltinCapabilitiesStore(api: BuiltinCapabilitiesApi = builtinCapabilitiesApi) {
	const state = reactive({
		capabilities: { vision: {}, image_generation: {}, web: {} } as Capabilities,
		data: null as BuiltinCapabilitiesResponse | null,
		credentials: [] as Choice[],
		loading: true,
		saving: false,
		errors: {} as Record<string, string>,
	});
	const lifetime = new AbortController();
	async function initialize() {
		void api
			.credentials(lifetime.signal)
			.then((values) => {
				if (!lifetime.signal.aborted) state.credentials = values;
			})
			.catch(() => undefined);
		try {
			const value = await api.load(lifetime.signal);
			if (!lifetime.signal.aborted) {
				state.data = value;
				state.capabilities = structuredClone(value.capabilities);
			}
		} catch {
			if (!lifetime.signal.aborted) notificationManager.fromBackend(t("Failed to load built-in capabilities"));
		} finally {
			if (!lifetime.signal.aborted) state.loading = false;
		}
	}
	async function save() {
		state.errors = validateCapabilities(state.capabilities);
		if (Object.keys(state.errors).length || state.saving) return;
		state.saving = true;
		try {
			const value = await api.save(builtinCapabilitiesFormValues(state.capabilities));
			if (!lifetime.signal.aborted) {
				state.data = value;
				state.capabilities = structuredClone(value.capabilities);
				notificationManager.success("Built-in capabilities updated");
			}
		} catch (error: unknown) {
			if (!lifetime.signal.aborted)
				notificationManager.fromBackend(error instanceof Error ? error.message : t("Failed to update built-in capabilities"));
		} finally {
			if (!lifetime.signal.aborted) state.saving = false;
		}
	}
	return {
		state,
		initialize,
		save,
		dispose: () => {
			lifetime.abort();
		},
	};
}
