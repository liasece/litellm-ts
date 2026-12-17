import { z } from "zod";
import { requestJson } from "../../platform/api/HttpApiClient";

export interface CodexApiConfig {
	readonly default_model: string;
	readonly aliases: Readonly<Record<string, string>>;
}

export interface CodexApiModel {
	readonly slug: string;
	readonly display_name: string;
	readonly description: string;
	readonly visibility: "list" | "hide";
	readonly priority: number;
	readonly target: string | null;
	readonly explicit_target: string | null;
}

export interface CodexApiConfigView {
	readonly config: CodexApiConfig;
	readonly models: readonly CodexApiModel[];
	readonly codex_version: string;
}

const configSchema = z
	.object({
		default_model: z.string().nullish(),
		aliases: z.record(z.string(), z.string()).default({}),
	})
	.passthrough();
const modelSchema = z
	.object({
		slug: z.string(),
		display_name: z.string(),
		description: z.string().nullish(),
		visibility: z.enum(["list", "hide"]).catch("list"),
		priority: z.number(),
		target: z.string().nullish(),
		explicit_target: z.string().nullish(),
	})
	.passthrough();
const viewSchema = z
	.object({
		config: configSchema,
		models: z.array(modelSchema),
		codex_version: z.string(),
	})
	.passthrough();

function parseView(payload: unknown): CodexApiConfigView {
	const parsed = viewSchema.parse(payload);
	return {
		config: {
			default_model: parsed.config.default_model ?? "",
			aliases: parsed.config.aliases,
		},
		models: parsed.models.map((model) => ({
			slug: model.slug,
			display_name: model.display_name,
			description: model.description ?? "",
			visibility: model.visibility,
			priority: model.priority,
			target: model.target ?? null,
			explicit_target: model.explicit_target ?? null,
		})),
		codex_version: parsed.codex_version,
	};
}

export function fetchCodexApiConfig(): Promise<CodexApiConfigView> {
	return requestJson("/codex-api/config", {}, parseView);
}

export function saveCodexApiConfig(config: { default_model?: string; aliases: Record<string, string> }): Promise<CodexApiConfigView> {
	return requestJson("/codex-api/config", { method: "POST", body: JSON.stringify(config) }, parseView);
}
