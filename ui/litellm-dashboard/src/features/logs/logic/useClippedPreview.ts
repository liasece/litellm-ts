import { nextTick, onBeforeUnmount, onMounted, onUpdated, ref, watch, type Ref } from "vue";

/**
 * 检测预览是否还有被行数上限裁掉的文本。
 *
 * `-webkit-line-clamp` 在部分元素组合或中文换行下只裁切、不画省略号；`scrollHeight`
 * 仍包含完整文本高度，可以据此补一个稳定的省略号标记，而不是靠字符数猜。
 */
export function useClippedPreview(target: Ref<HTMLElement | null>, deps: () => unknown = () => null) {
	const clipped = ref(false);
	let observer: ResizeObserver | null = null;
	const measure = (): void => {
		const element = target.value;
		clipped.value = Boolean(element && element.scrollHeight > element.clientHeight + 1);
	};
	const measureAfterRender = (): void => {
		void nextTick(measure);
	};
	onMounted(() => {
		measureAfterRender();
		if (typeof ResizeObserver !== "undefined" && target.value) {
			observer = new ResizeObserver(measure);
			observer.observe(target.value);
		} else {
			window.addEventListener("resize", measure);
		}
	});
	onBeforeUnmount(() => {
		observer?.disconnect();
		observer = null;
		window.removeEventListener("resize", measure);
	});
	onUpdated(measureAfterRender);
	watch(deps, measureAfterRender);
	return clipped;
}
