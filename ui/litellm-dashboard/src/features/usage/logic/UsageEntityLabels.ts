import { t } from "../../platform/i18n/Locale";

const labels = { model: "Model", key: "Key", mcp: "MCP Server", endpoint: "Endpoint", agent: "Agent", account: "Account" } as const;
export type UsageEntityKind = keyof typeof labels;

export function usageEntityLabel(kind: UsageEntityKind, inline = false) {
	const label = t(labels[kind]);
	if (!inline) return label;
	return kind === "mcp" ? label.replace("Server", "server") : label.toLowerCase();
}
