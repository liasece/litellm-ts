import { t, type Message } from "../../platform/i18n/Locale";
import type { SessionDetailData, SessionUsagePoint } from "../data/SessionDetailData";

const eventNames: Readonly<Record<string, Message>> = {
	model_switch: "Model switch",
	prune: "History trimmed",
	compact: "Context compaction",
	continuation: "Context resumed",
	retry: "Retry",
	fork: "Branch fork",
	resume: "Request resumed",
	summary: "Context summary",
	suggestion: "Follow-up suggestions",
	internal: "Internal call",
	source: "Compression source",
	main: "Main conversation",
};
const reasons: Readonly<Record<string, Message>> = {
	shared_prefix: "The new branch shares a long prefix with its parent.",
	scope_change: "The session identifier appears under different access scopes.",
	depth_drop: "The recorded context became shorter.",
	missing_branch: "Some requests have no recorded branch.",
	missing_continuation: "A summary has no matching continuation.",
	failed_retries: "Several consecutive requests failed.",
	repeated_context: "A large context was sent repeatedly.",
	cache_drop: "The input cache hit rate fell.",
};
export function eventLabel(event: string) {
	return Object.hasOwn(eventNames, event) ? t(eventNames[event]!) : event;
}
export function evidenceText(item: SessionDetailData["anomalies"][number]) {
	const reason = Object.hasOwn(reasons, item.reason) ? t(reasons[item.reason]!) : t("Review the request log for details.");
	const unit = (n: number) => (item.reason === "cache_drop" ? n.toFixed(1) + "%" : n.toLocaleString());
	const value = unit(item.value);
	if (item.reason === "shared_prefix" && item.baseline !== null)
		return reason + " " + t("{shared} of {total} messages shared", { shared: value, total: unit(item.baseline) });
	if (item.baseline !== null) return reason + " " + unit(item.baseline) + " → " + value;
	return reason + " " + t("Observed count {count}", { count: value });
}
export function shortBranch(id: string) {
	return id.replace(/^b_/, "").slice(0, 8);
}
export function inputHitRate(point: Pick<SessionUsagePoint, "prompt_tokens" | "cache_read_input_tokens">) {
	return point.prompt_tokens > 0 ? (point.cache_read_input_tokens * 100) / point.prompt_tokens : null;
}
export function percent(value: number | null) {
	return value === null ? "—" : value.toFixed(1) + "%";
}
