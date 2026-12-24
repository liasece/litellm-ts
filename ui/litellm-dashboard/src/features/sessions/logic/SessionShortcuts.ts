import { t } from "../../platform/i18n/Locale";
import type { SessionFilters } from "../support/SessionsModels";

const minimums = { requests: "20", branches: "2", compactions: "1" } as const;
type Shortcut = "active" | "issues" | keyof typeof minimums;
function selected(filters: SessionFilters, key: Shortcut) {
	if (key === "active") return filters.status?.length === 1 && filters.status[0] === "active";
	if (key === "issues") return filters.health?.length === 1 && filters.health[0] === "any";
	return filters[`min_${key}`] === minimums[key] && !filters[`max_${key}`];
}
export function quickSessionFilters(filters: SessionFilters) {
	const item = (key: Shortcut, label: string, icon: string) => ({ key, label, icon, active: selected(filters, key) });
	return [
		item("active", t("Active only"), "ClockIcon"),
		item("requests", t("Long sessions (≥20)"), "MessageSquare"),
		item("branches", t("Multiple branches"), "GitBranch"),
		item("compactions", t("With compactions"), "LayersIcon"),
		item("issues", t("With issues"), "AlertTriangle"),
	];
}
// 快捷条件与列筛选共享同一个字段，避免旧上界与新的下界互斥。
export function toggleSessionShortcut(filters: SessionFilters, key: Shortcut): SessionFilters {
	const clear = selected(filters, key);
	if (key === "active") return { ...filters, status: clear ? undefined : ["active"] };
	if (key === "issues") return { ...filters, health: clear ? undefined : ["any"] };
	return { ...filters, [`min_${key}`]: clear ? undefined : minimums[key], [`max_${key}`]: undefined };
}
