import { sessionSignal } from "../../gateway/data/SessionScope";
import { t } from "@/features/platform/i18n/Locale";
import { ref, shallowRef } from "vue";

/** 单个视图当前订阅的查询。各视图、详情和选择器各有取消句柄，不取消其他消费者的读。 */
export function createAccessResource<T>(initialLoading = false) {
	const data = shallowRef<T | null>(null);
	const loading = ref(initialLoading),
		pending = ref(false),
		error = ref(""),
		message = ref("");
	let request: AbortController | null = null;
	let disposed = false;
	const owner = sessionSignal();
	owner.addEventListener("abort", dispose, { once: true });

	// 取消本身即为终态。即便底层没有及时 reject，旧请求也无权修改下一次查询的状态。
	function cancel() {
		request?.abort();
		request = null;
		loading.value = false;
	}
	function clear() {
		cancel();
		data.value = null;
		error.value = "";
		message.value = "";
	}
	async function read(load: (signal: AbortSignal) => Promise<T>, fallback: () => string) {
		if (disposed) return;
		cancel();
		const current = new AbortController();
		request = current;
		loading.value = true;
		error.value = "";
		try {
			const result = await load(current.signal);
			if (request === current) data.value = result;
		} catch (reason) {
			if (request === current && !(reason instanceof DOMException && reason.name === "AbortError"))
				error.value = reason instanceof Error ? reason.message : fallback();
		} finally {
			if (request === current) {
				request = null;
				loading.value = false;
			}
		}
	}
	async function write(operation: () => Promise<unknown>, success: string, reload?: () => void | Promise<void>) {
		if (disposed || pending.value) return false;
		pending.value = true;
		message.value = "";
		error.value = "";
		try {
			await operation();
			if (disposed) return false;
			// 即使写入期间有人手动刷新，旧回包也不能覆盖写后的查询。
			cancel();
			message.value = success;
			await reload?.();
			return !disposed;
		} catch (reason) {
			if (!disposed) error.value = reason instanceof Error ? reason.message : t("Request failed");
			return false;
		} finally {
			pending.value = false;
		}
	}
	function dispose() {
		if (disposed) return;
		owner.removeEventListener("abort", dispose);
		disposed = true;
		pending.value = false;
		clear();
	}
	return { data, view: { data, status: { loading, pending, error, message }, clear, dispose }, read, write, clear };
}
