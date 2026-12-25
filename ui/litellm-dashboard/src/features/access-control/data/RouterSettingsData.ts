import { t } from "@/features/platform/i18n/Locale";
import { createAccessResource } from "./AccessResource";
import { z } from "zod";
import { routerSettingsData } from "../../router-settings/data/RouterSettingsData";
export const routerFieldSchema = z
	.object({
		field_name: z.string(),
		ui_field_name: z.string().optional(),
		field_description: z.string().optional(),
		options: z.array(z.string()).nullish(),
		link: z.string().nullish(),
	})
	.passthrough();
export function loadRouterSettings(signal?: AbortSignal) {
	return routerSettingsData.metadata(signal).then((value) =>
		z
			.object({
				fields: z.array(routerFieldSchema),
				current_values: z.record(z.string(), z.unknown()).optional(),
				routing_strategy_descriptions: z.record(z.string(), z.string()).optional(),
			})
			.passthrough()
			.parse(value),
	);
}
export type RouterField = z.infer<typeof routerFieldSchema>;

export function routerFieldsData() {
	const resource = createAccessResource<Awaited<ReturnType<typeof loadRouterSettings>>>();
	function load() {
		return resource.read(loadRouterSettings, () => t("Failed to load router settings"));
	}
	return { ...resource.view, load };
}
