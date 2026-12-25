import { shallowReactive } from "vue";
import { fetchSessionOptions } from "../data/SessionsData";
import type { SessionOptions } from "../support/SessionsModels";

function emptyOptions(): SessionOptions {
	return { models: [], aliases: [], users: [] };
}

/** 候选与整个可见范围相关，不能从当前分页行推导。切换团队后立即撤下旧团队的候选。 */
export function createSessionOptionsStore(fetchOptions = fetchSessionOptions) {
	const state = shallowReactive({ options: emptyOptions(), loading: false, failed: false });
	let request: AbortController | undefined;
	let disposed = false;
	let scope: string | undefined;
	async function load(teamId?: string) {
		if (disposed) return;
		const nextScope = teamId?.trim() || undefined;
		if (request && scope === nextScope) return;
		request?.abort();
		if (scope !== nextScope) state.options = emptyOptions();
		scope = nextScope;
		const current = new AbortController();
		request = current;
		state.loading = true;
		state.failed = false;
		const timeout = setTimeout(() => {
			if (request !== current) return;
			request = undefined;
			state.failed = true;
			state.loading = false;
			current.abort();
		}, 20000);
		current.signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
		try {
			const options = await fetchOptions(nextScope, current.signal);
			if (request === current) state.options = options;
		} catch {
			if (request === current) state.failed = true;
		} finally {
			clearTimeout(timeout);
			if (request === current) {
				request = undefined;
				state.loading = false;
			}
		}
	}
	function dispose() {
		disposed = true;
		request?.abort();
		request = undefined;
		state.options = emptyOptions();
		state.loading = false;
	}
	return { state, load, dispose };
}
