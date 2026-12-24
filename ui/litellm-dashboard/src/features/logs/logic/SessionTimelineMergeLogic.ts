import type { SessionTimelineResponse, SessionTimelineUpdate } from "../support/SessionTimelineModels";
export function applySessionTimelineUpdate(
	previous: SessionTimelineResponse | undefined,
	update: SessionTimelineUpdate,
): SessionTimelineResponse {
	const byId = new Map((previous?.data ?? []).map((event) => [event.id, event]));
	for (const event of update.upsert) byId.set(event.id, event);
	for (const id of update.removed ?? []) byId.delete(id);
	const previousOrder = (previous?.data ?? []).map((event) => event.id).filter((id) => byId.has(id));
	const appendedOrder = update.upsert.map((event) => event.id).filter((id) => !previousOrder.includes(id));
	const data = (update.order ?? [...previousOrder, ...appendedOrder]).flatMap((id) => {
		const event = byId.get(id);
		return event ? [event] : [];
	});
	return {
		data,
		summary: update.summary,
		active_requests: update.active_requests,
		...((update.branches ?? previous?.branches) ? { branches: update.branches ?? previous?.branches } : {}),
		...(previous?.window ? { window: previous.window } : {}),
	};
}
export function safeSessionError(error: unknown, fallback: string, limit = 300): string {
	const message = error instanceof Error ? error.message : fallback;
	return /^\s*(?:<!doctype\s+html|<html)\b/i.test(message) ? fallback : message.slice(0, limit);
}

/** 按父子关系排列分支。不可见父节点不应隐藏其可见子树，深层分叉也无需递归调用。 */
export function orderLineageBranches<T extends { branch_id: string; parent_branch_id: string | null }>(branches: readonly T[]) {
	const visible = new Set(branches.map((branch) => branch.branch_id));
	const children = new Map<string | null, T[]>();
	for (const branch of branches) {
		const parent = branch.parent_branch_id && visible.has(branch.parent_branch_id) ? branch.parent_branch_id : null;
		const siblings = children.get(parent) ?? [];
		siblings.push(branch);
		children.set(parent, siblings);
	}
	const ordered: { branch: T; depth: number }[] = [];
	const seen = new Set<string>();
	const stack = (children.get(null) ?? []).map((branch) => ({ branch, depth: 0 })).reverse();
	while (stack.length) {
		const item = stack.pop();
		if (!item || seen.has(item.branch.branch_id)) continue;
		seen.add(item.branch.branch_id);
		ordered.push(item);
		for (const child of (children.get(item.branch.branch_id) ?? []).reverse()) {
			stack.push({ branch: child, depth: item.depth + 1 });
		}
	}
	return ordered;
}
