import { onMounted, onBeforeUnmount, watch, type Ref } from "vue";

/**
 * The keyboard can shrink or pan the visual viewport without resizing the layout
 * viewport. DOMRect coordinates are relative to the latter. Keep pinch zoom native.
 */
export function readViewport() {
	const visual = window.visualViewport;
	const usable = visual && visual.scale === 1 ? visual : null;
	const width = usable?.width ?? window.innerWidth;
	const height = usable?.height ?? window.innerHeight;
	const top = usable?.offsetTop ?? 0;
	const left = usable?.offsetLeft ?? 0;
	return { width, height, top, left, right: left + width, bottom: top + height, layoutHeight: window.innerHeight };
}

export function observeViewport(listener: () => void): () => void {
	const visual = window.visualViewport;
	window.addEventListener("resize", listener);
	visual?.addEventListener("resize", listener);
	visual?.addEventListener("scroll", listener);
	return () => {
		window.removeEventListener("resize", listener);
		visual?.removeEventListener("resize", listener);
		visual?.removeEventListener("scroll", listener);
	};
}

/** Floating controls subscribe for their visible lifetime, including inside dialogs. */
export function useOpenViewport(open: Ref<boolean>, reposition: () => void): void {
	watch(open, (visible, _, cleanup) => {
		if (visible) cleanup(observeViewport(reposition));
	});
}

/** Portal surfaces mount outside #app, so publish geometry on their common root. */
export function useViewportLayout(): void {
	let release: (() => void) | undefined;
	onMounted(() => {
		const style = document.documentElement.style;
		function update() {
			const { top, height, bottom, layoutHeight } = readViewport();
			style.setProperty("--ui-viewport-height", height + "px");
			style.setProperty("--ui-viewport-top", top + "px");
			style.setProperty("--ui-viewport-bottom", Math.max(0, layoutHeight - bottom) + "px");
		}
		const stop = observeViewport(update);
		update();
		release = () => {
			stop();
			for (const key of ["height", "top", "bottom"]) style.removeProperty("--ui-viewport-" + key);
		};
	});
	onBeforeUnmount(() => release?.());
}

export function preferredScrollBehavior(): ScrollBehavior {
	return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
}
