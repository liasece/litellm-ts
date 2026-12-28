import { shallowRef } from "vue";
import { z } from "zod";
import { requestJson } from "../../gateway/data/Requests";
import type { ModelCooldown } from "../support/ModelModels";
import { modelCooldownSchema } from "./ModelsData";

const routesSchema = z.object({ data: z.array(modelCooldownSchema.extend({ targets: z.array(z.string()) })) });

/** 别名和回退目标可能跨页。每个部署只读一份倒计时，所有可见引用共用。 */
export function createModelCooldownData() {
	const routes = shallowRef(new Map<string, ModelCooldown[]>());
	let controller: AbortController | undefined;
	async function refresh() {
		controller?.abort();
		controller = new AbortController();
		const { signal } = controller;
		const result = await requestJson("/model/cooldowns", { signal }, (value) => routesSchema.parse(value));
		if (signal.aborted) return;
		const next = new Map<string, ModelCooldown[]>();
		for (const cooldown of result.data) {
			for (const name of cooldown.targets) {
				const group = next.get(name) ?? [];
				group.push(cooldown);
				next.set(name, group);
			}
		}
		routes.value = next;
	}
	function reset() {
		controller?.abort();
		routes.value = new Map();
	}
	function clear({ deployment_id, expires_at }: ModelCooldown) {
		return requestJson("/model/cooldown/clear", { method: "POST", body: JSON.stringify({ deployment_id, expires_at }) });
	}
	return { routes, refresh, reset, clear };
}
