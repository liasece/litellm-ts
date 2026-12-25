import { shallowReactive } from "vue";
import { HttpApiError } from "../../platform/support/HttpApiErrorSupport";
import { fetchSessionDetail, type SessionDetailData, type SessionDetailScope } from "../data/SessionDetailData";

// 同一页可能同时被实时通知和“加载更多”命中。用原游标锚定旧页，更新首屏时只拼接仍连续的区间。
function mergePage(old: SessionDetailData, fresh: SessionDetailData, earlier: boolean): SessionDetailData {
	if (!earlier) {
		const boundary = old.requests.findIndex((row) => row.request_id === fresh.requests.at(-1)?.request_id);
		if (!fresh.next_cursor || boundary < 0) return fresh;
		// 重新读取过的范围完全以新响应为准，不把已消失的请求重新拼回当前窗口。
		return { ...fresh, requests: [...fresh.requests, ...old.requests.slice(boundary + 1)], next_cursor: old.next_cursor };
	}
	const requests = new Map(old.requests.map((row) => [row.request_id, row]));
	for (const row of fresh.requests) requests.set(row.request_id, row);
	return { ...fresh, requests: [...requests.values()] };
}

export function createSessionDetailStore(readPage = fetchSessionDetail) {
	const state = shallowReactive({
		data: undefined as SessionDetailData | undefined,
		loading: false,
		paging: false,
		error: false,
		denied: false,
	});
	let scope: SessionDetailScope | undefined;
	let current: AbortController | undefined;
	let pending = false;
	async function load(earlier = false) {
		if (!scope) return;
		if (current) {
			if (!earlier) pending = true;
			return;
		}
		const cursor = earlier ? state.data?.next_cursor : undefined;
		if (earlier && !cursor) return;
		const request = new AbortController();
		current = request;
		state.loading = !earlier;
		state.paging = earlier;
		state.error = false;
		try {
			const fresh = await readPage(scope, request.signal, cursor ?? undefined);
			if (request.signal.aborted) return;
			state.denied = false;
			state.data = state.data ? mergePage(state.data, fresh, earlier) : fresh;
		} catch (error) {
			if (request.signal.aborted) return;
			state.error = true;
			if (error instanceof HttpApiError && [401, 403, 404].includes(error.status)) {
				state.denied = true;
				state.data = undefined;
			}
		} finally {
			if (current === request) {
				current = undefined;
				state.loading = false;
				state.paging = false;
				if (pending) {
					pending = false;
					void load();
				}
			}
		}
	}
	function close() {
		current?.abort();
		current = undefined;
		scope = undefined;
		pending = false;
		Object.assign(state, { data: undefined, loading: false, paging: false, error: false, denied: false });
	}
	function bind(next?: SessionDetailScope) {
		close();
		if (!next) return;
		scope = { ...next, group: { ...next.group } };
		return load();
	}
	return { state, bind, close, refresh: () => load(), more: () => load(true) };
}
