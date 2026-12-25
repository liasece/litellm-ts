import { z } from "zod";
import { requestJson } from "../../../gateway/data/Requests";
const schema = z
	.object({ litellm_version: z.string().optional(), log_level: z.string().optional(), is_detailed_debug: z.boolean().optional() })
	.passthrough();
export type HealthReadiness = z.infer<typeof schema>;
export async function fetchHealthReadiness(signal?: AbortSignal): Promise<HealthReadiness> {
	return requestJson("/health/readiness", { signal }, (value) => schema.parse(value));
}
