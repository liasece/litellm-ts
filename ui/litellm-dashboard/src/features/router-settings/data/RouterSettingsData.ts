import { z } from "zod";
import { queryRoutableModels } from "../../models/data/ModelQueries";
import { requestJson } from "../../gateway/data/Requests";
import { proxyConfigApi } from "../../proxy-config/data/ProxyConfigData";
const record = z.record(z.string(), z.unknown());
export const routerSettingsData = {
	load: proxyConfigApi.callbacks,
	metadata: (signal?: AbortSignal) => requestJson("/router/settings", { signal }, (value) => record.parse(value)),
	general: (signal?: AbortSignal) => proxyConfigApi.list("general_settings", signal),
	update: proxyConfigApi.update,
	updateField: (name: string, value: unknown) => proxyConfigApi.updateField("general_settings", name, value),
	resetField: (name: string) => proxyConfigApi.deleteField("general_settings", name),
	candidates: (signal?: AbortSignal) =>
		queryRoutableModels(signal).then((value) => {
			const parsed = Array.isArray(value) ? value : record.parse(value).data;
			return z.array(z.object({ model_name: z.string(), type: z.string().optional() }).passthrough()).parse(parsed || []);
		}),
};
