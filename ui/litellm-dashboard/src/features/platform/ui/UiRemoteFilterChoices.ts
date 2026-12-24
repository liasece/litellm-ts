import { reactive } from "vue";
import type { UiTableFilterChoice, UiTableFilterRemoteControl } from "./UiTableFilterModels";

/** 一个面板字段持有一次搜索的分页进度。输入变化立即取消旧请求，翻页失败仍可重试原页。 */
export function createRemoteFilterChoices(control: UiTableFilterRemoteControl) {
	const state = reactive({
		options: [...(control.initialOptions ?? [])] as UiTableFilterChoice[],
		loading: false,
		failed: false,
		hasMore: false,
	});
	let term = "";
	let page = 1;
	let request: AbortController | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function cancel() {
		clearTimeout(timer);
		request?.abort();
		request = undefined;
	}

	async function load() {
		if (request || (page > 1 && !state.hasMore)) return;
		const controller = new AbortController();
		request = controller;
		state.loading = true;
		state.failed = false;
		try {
			const result = await control.search(term, page, controller.signal);
			if (controller.signal.aborted) return;
			const choices = "options" in result ? result.options : result;
			const byId = new Map((page === 1 ? [] : state.options).map((choice) => [choice.value, choice]));
			for (const choice of choices) byId.set(choice.value, choice);
			state.options = [...byId.values()];
			state.hasMore = "options" in result && result.hasMore;
			page++;
		} catch {
			if (!controller.signal.aborted) state.failed = true;
		} finally {
			if (!controller.signal.aborted) {
				request = undefined;
				state.loading = false;
			}
		}
	}

	function search(value: string) {
		cancel();
		term = value;
		page = 1;
		state.loading = true;
		state.failed = false;
		state.hasMore = false;
		timer = setTimeout(() => void load(), 250);
	}

	return { state, load, search, dispose: cancel };
}
