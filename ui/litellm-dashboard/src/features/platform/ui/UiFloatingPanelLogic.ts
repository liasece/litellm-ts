export interface FloatingAnchorRect {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

export interface FloatingPanelSize {
	width: number;
	height: number;
}

export interface FloatingViewportSize {
	width: number;
	height: number;
}

export interface FloatingPanelOptions {
	/** 触发器与面板之间的间距。 */
	gap?: number;
	/** 面板与视口之间保留的安全距离。 */
	margin?: number;
	/** 面板优先对齐触发器的左边缘还是右边缘。 */
	align?: "start" | "end";
	/**
	 * 向下撑满可用高度，并且不翻到触发器上方。
	 *
	 * 用于候选值远多于面板高度的筛选（例如模型列表）：翻到上方会让面板顶住视口顶部、
	 * 位置随内容多少上下跳，读者失去「面板属于这个表头」的空间感。此时返回的位置固定
	 * 贴着触发器下边缘，高度上限交给 `maxHeight`，由面板内部的列表滚动。
	 */
	fill?: boolean;
}

export interface FloatingPanelPosition {
	top: number;
	left: number;
	/** 面板高度上限；缺省表示由面板自身样式决定。 */
	maxHeight?: number;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), Math.max(min, max));
}

/** 向下撑满至少需要这么多高度，否则面板既放不下候选列表也放不下操作区。 */
const MIN_FILL_HEIGHT = 240;

/**
 * 计算浮层的视口坐标：默认贴住触发器下方，向下放不下时翻到上方，并始终把面板夹在视口内。
 *
 * 浮层需要渲染到页面容器之外（Teleport）才不会被祖先的 overflow 裁切，此时它只能使用视口坐标，
 * 不能沿用相对触发器的 absolute 定位，所以左右位置必须在这里夹紧，否则贴边触发器会把面板推到视口外。
 */
export function computeFloatingPanelPosition(
	anchor: FloatingAnchorRect,
	panel: FloatingPanelSize,
	viewport: FloatingViewportSize,
	options: FloatingPanelOptions = {},
): FloatingPanelPosition {
	const gap = options.gap ?? 8;
	const margin = options.margin ?? 8;
	const left = clamp(options.align === "end" ? anchor.right - panel.width : anchor.left, margin, viewport.width - panel.width - margin);
	const below = anchor.bottom + gap;
	const available = viewport.height - margin - below;
	if (options.fill && available >= MIN_FILL_HEIGHT) {
		// 位置只由触发器决定，内容多少不改变面板以哪条边为起点。
		// 高度取到视口底部为止：列表在面板内滚动，Clear/Apply 始终留在视口内。
		return { top: below, left, maxHeight: available };
	}
	// 下方空间不足时仍按默认规则翻转，否则面板只剩一条边，比抬到上方更难用。
	const fitsBelow = below + panel.height <= viewport.height - margin;
	return {
		top: clamp(fitsBelow ? below : anchor.top - panel.height - gap, margin, viewport.height - panel.height - margin),
		left,
	};
}
