<script setup lang="ts">
import { t, locale } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { SessionGroupRef } from "../../../support/LogsModels";
import type { SessionTimelineEvent } from "../../../support/SessionTimelineModels";
import { createSessionTimelineStore } from "../../../stores/SessionTimelineStore";
import { orderLineageBranches } from "../../../logic/SessionTimelineMergeLogic";
import { formatSessionKey } from "../../../logic/SessionTimelineContentLogic";
import {
	keepsTimelineScrollAnchor,
	reachesTimelineEarlierEnd,
	reachesTimelineNewerEnd,
	timelineAnchorShift,
} from "../../../logic/SessionTimelineScrollLogic";
import { useMoneyFormatter } from "../../../../platform/stores/PriceDisplayStore";
import UiDrawer from "../../../../platform/ui/UiDrawer.vue";
import UiTabs from "../../../../platform/ui/UiTabs.vue";
import type { UiTabItem } from "../../../../platform/ui/UiTypes";
import UiButton from "../../../../platform/ui/UiButton.vue";
import UiIcon from "../../../../platform/ui/UiIcon.vue";
import UiTag from "../../../../platform/ui/UiTag.vue";
import UiAlert from "../../../../platform/ui/UiAlert.vue";
import UiSpinner from "../../../../platform/ui/UiSpinner.vue";
import UiEmptyState from "../../../../platform/ui/UiEmptyState.vue";
import UiLucideIcon from "../../../../platform/ui/UiLucideIcon.vue";
import ModelName from "../../../../providers/ui/ModelNameComponent.vue";
import SessionTimelineLazyContentComponent from "./SessionTimelineLazyContentComponent.vue";
import "./SessionTimelineStyles.css";
import "./SessionContextStyles.css";
const props = defineProps<{ open: boolean; sessionGroup: SessionGroupRef; teamId?: string }>();
defineEmits<{ close: []; "open-log": [event: SessionTimelineEvent] }>();
const store = createSessionTimelineStore(),
	state = store.state,
	money = useMoneyFormatter(),
	summary = computed(() => state.response?.summary),
	keys = computed(() => (summary.value?.keys ?? []).map(formatSessionKey));
/**
 * 分支 Tab 的显示数据。
 *
 * 分支由服务端按 system 根分组并按消息数降序返回；这里只做展示映射，切换时过滤
 * 已加载事件，不触发新的网络请求。
 */
const branchItems = computed<UiTabItem[]>(() =>
	store.branches.value.map((branch) => ({
		key: branch.id,
		label: branch.label,
		count: branch.request_count,
	})),
);
function eventLabel(item: SessionTimelineEvent) {
	switch (item.auxiliary?.kind) {
		case "compact":
			return t("Context compaction");
		case "summary":
			return t("Context summary");
		case "suggestion":
			return t("Follow-up suggestions");
		default:
			return item.label;
	}
}
/** 吸顶摘要的实际高度：跳转时要把目标条目停在它下方，而不是被摘要盖住。 */
const summaryEl = ref<HTMLElement | null>(null);
const lineageBranches = computed(() => orderLineageBranches(state.lineage));
const displayedEvents = store.displayed;
const scrollBranchId = computed(() => state.lineageBranchId ?? store.activeBranchId.value);
const shortLineageBranchId = (branchId: string): string => branchId.slice(2, 10);
const activeUserEventId = ref(""),
	locatedUserEventId = ref("");
const anchorPreview = ref<{ id: string; preview: string; timestamp: string; top: number } | null>(null);
let locatedTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * 用户消息在时间线中的定位点。
 *
 * 只收录屏幕上的用户事件：分页之外的更早/更新消息还没有 DOM，给一个点却点不到会误导。
 * `preview` 供悬停提示与读屏使用，不参与滚动计算。
 */
const userAnchors = computed(() =>
	displayedEvents.value.flatMap((item) => {
		if (item.role !== "user") return [];
		const text = (item.content ?? "").replace(/\s+/g, " ").trim();
		return [{ id: item.id, preview: text.slice(0, 140) || item.label, timestamp: item.timestamp }];
	}),
);
watch(
	[() => props.open, () => props.sessionGroup.type, () => props.sessionGroup.id, () => props.teamId],
	() => store.bind(props.sessionGroup, props.teamId, props.open),
	{ immediate: true },
);
const root = ref<HTMLElement | null>(null);
let stopScroll: (() => void) | null = null,
	scrollBody: HTMLElement | null = null,
	/** 上一次已经画到页面上的排序，用来区分「来了新事件」和「读者切换了排序」。 */
	renderedNewestFirst = state.newestFirst,
	/** 排序切换在下一次 DOM 更新后要把读者带到新顺序的开头，不能沿用旧视觉位置。 */
	orderChanged = false,
	/** 当前已画到页面上的分支，用来区分「来了新事件」和「读者切换了分支」。 */
	renderedBranchId = scrollBranchId.value,
	branchChanged = false,
	/** 内容变化前记下的视野内条目（顶部、中部、底部各一个），用来把读者看到的位置固定住。 */
	scrollAnchor: Array<{ id: string; offset: number }> = [];
const TIMELINE_EVENT_SELECTOR = "[data-event-id]";
/**
 * 取出滚动容器视野内的时间线条目。
 *
 * 条目按显示顺序纵向排列、位置单调，二分探测起点即可，长会话不必逐条量取。
 * @param body - 滚动容器
 * @param containerTop - 滚动容器视口顶部在页面坐标中的位置
 * @param containerBottom - 滚动容器视口底部在页面坐标中的位置
 */
function visibleEvents(body: HTMLElement, containerTop: number, containerBottom: number): HTMLElement[] {
	const nodes = body.querySelectorAll<HTMLElement>(TIMELINE_EVENT_SELECTOR);
	let low = 0,
		high = nodes.length - 1,
		start = -1;
	while (low <= high) {
		const middle = (low + high) >> 1,
			node = nodes[middle];
		if (!node) break;
		if (node.getBoundingClientRect().bottom > containerTop) {
			start = middle;
			high = middle - 1;
		} else low = middle + 1;
	}
	if (start < 0) return [];
	const visible: HTMLElement[] = [];
	for (let index = start; index < nodes.length; index += 1) {
		const node = nodes[index];
		if (!node || node.getBoundingClientRect().top >= containerBottom) break;
		visible.push(node);
	}
	return visible;
}
/**
 * 根据当前视野更新右侧定位条上的高亮。
 *
 * 以滚动容器中线为探针，取最后一个已经越过中线的用户消息；即使消息很长、一个屏幕
 * 只露出半条，定位条也会指向读者正在看的那一条。
 * @param body - 抽屉的滚动容器
 */
function updateActiveUserAnchor(body: HTMLElement | null = scrollBody) {
	const anchors = userAnchors.value;
	if (!body || !anchors.length) {
		activeUserEventId.value = "";
		return;
	}
	const probe = body.getBoundingClientRect().top + body.clientHeight / 2,
		nodes = body.querySelectorAll<HTMLElement>(".session-timeline__event--user[data-event-id]");
	let active = anchors[0]?.id ?? "";
	for (const node of nodes) {
		const eventId = node.dataset.eventId;
		if (!eventId) continue;
		if (node.getBoundingClientRect().top <= probe) active = eventId;
		else break;
	}
	activeUserEventId.value = active;
}
/**
 * 点击右侧定位点后，把目标用户消息直接放到吸顶摘要下方。
 *
 * 不用 `scrollIntoView`：它不知道抽屉摘要吸顶占了多高，目标会被盖住；这里按
 * 滚动容器坐标计算，长距离跳转也不经过动画，点击即到位。
 * @param eventId - 目标用户消息的事件 id
 */
function placeUserMessage(body: HTMLElement, node: HTMLElement) {
	const bodyRect = body.getBoundingClientRect(),
		stickyHeight = summaryEl.value?.getBoundingClientRect().height ?? 0,
		delta = node.getBoundingClientRect().top - bodyRect.top - stickyHeight - 12;
	body.scrollTop = Math.max(0, body.scrollTop + delta);
}
function jumpToUserMessage(eventId: string) {
	const body = scrollBody;
	if (!body) return;
	const node = body.querySelector<HTMLElement>(`${TIMELINE_EVENT_SELECTOR}[data-event-id="${CSS.escape(eventId)}"]`);
	if (!node) return;
	placeUserMessage(body, node);
	activeUserEventId.value = eventId;
	locatedUserEventId.value = eventId;
	// 跳转会把目标上方原本在屏外的 Markdown 懒加载内容带进视野，它们撑开高度后
	// 会把目标往下推。先立即落地，再在接下来几帧里跟着布局把目标放回摘要下方。
	let settleFrames = 0;
	const settle = () => {
		if (locatedUserEventId.value !== eventId || settleFrames >= 5) return;
		settleFrames += 1;
		placeUserMessage(body, node);
		requestAnimationFrame(settle);
	};
	requestAnimationFrame(settle);
	if (locatedTimer !== null) clearTimeout(locatedTimer);
	locatedTimer = setTimeout(() => {
		if (locatedUserEventId.value === eventId) locatedUserEventId.value = "";
	}, 1600);
	hideAnchorPreview();
}
/**
 * 悬停或聚焦定位点时，在定位条左侧显示一条消息摘要。
 *
 * 定位条本身只占 18px，放不下正文；预览用 fixed 浮层，不参与时间线滚动，也不会被
 * 定位条的 overflow 裁掉。
 * @param anchor - 用户消息定位点
 * @param event - 触发预览的鼠标或焦点事件
 */
function showAnchorPreview(anchor: { id: string; preview: string; timestamp: string }, event: Event) {
	const target = event.currentTarget;
	if (!(target instanceof HTMLElement)) return;
	const rect = target.getBoundingClientRect();
	anchorPreview.value = {
		...anchor,
		top: Math.max(12, Math.min(rect.top - 10, window.innerHeight - 120)),
	};
}
function hideAnchorPreview() {
	anchorPreview.value = null;
}
/**
 * 记录当前阅读位置：视野顶部、中部、底部各一个条目的 id 与相对容器顶部的偏移。
 *
 * 实时更新会把进行中的条目换成新的 id，多个样例保证至少有一个还能对上。
 * 最新优先且停在顶端时不记录：那里正是最新事件的位置，新事件应当直接出现。
 */
function captureScrollAnchor() {
	const body = scrollBody;
	if (!body) return;
	// 分支切换是读者主动换看另一段上下文，直接回到该分支时间线顶部。
	if (scrollBranchId.value !== renderedBranchId) {
		branchChanged = true;
		renderedBranchId = scrollBranchId.value;
		return;
	}
	const metrics = {
		newestFirst: state.newestFirst,
		scrollTop: body.scrollTop,
		clientHeight: body.clientHeight,
		scrollHeight: body.scrollHeight,
	};
	scrollAnchor = [];
	// 排序切换是读者主动换看的一端，按新顺序从这一端看起，不补回旧位置。
	if (state.newestFirst !== renderedNewestFirst) {
		orderChanged = true;
		return;
	}
	if (!keepsTimelineScrollAnchor(metrics)) return;
	const bounds = body.getBoundingClientRect(),
		containerTop = bounds.top,
		visible = visibleEvents(body, containerTop, bounds.bottom),
		picked = [visible[0], visible[Math.floor(visible.length / 2)], visible[visible.length - 1]];
	scrollAnchor = picked.flatMap((node) => {
		const id = node?.dataset.eventId;
		return node && id ? [{ id: id, offset: node.getBoundingClientRect().top - containerTop }] : [];
	});
}
/**
 * 把锚点条目放回原来的屏幕位置。
 *
 * 实时更新在视野上方插入事件、或往上补了更早的一页时，滚动高度会变大；只补回这段差值，
 * 读者正在看的内容不会跳动，也不会被拉回列表顶端或末尾。
 */
function restoreScrollAnchor() {
	const previous = scrollAnchor,
		body = scrollBody,
		switchedOrder = orderChanged,
		// 分支切换不一定经过滚动事件；直接比较已渲染分支，避免保留上一分支的滚动位置。
		switchedBranch = branchChanged || scrollBranchId.value !== renderedBranchId;
	scrollAnchor = [];
	orderChanged = false;
	branchChanged = false;
	renderedNewestFirst = state.newestFirst;
	renderedBranchId = scrollBranchId.value;
	if (!body) return;
	if (switchedOrder || switchedBranch) {
		// 切换后两端交换，旧 scrollTop 指向的是另一端的旧内容；统一回到新顺序的开头。
		body.scrollTop = 0;
		return;
	}
	if (!previous.length) return;
	const containerTop = body.getBoundingClientRect().top;
	// 视野里的条目可能被实时更新替换掉 id，按顶部、中部、底部的顺序取第一个还在的。
	for (const sample of previous) {
		const node = body.querySelector<HTMLElement>(`${TIMELINE_EVENT_SELECTOR}[data-event-id="${CSS.escape(sample.id)}"]`);
		if (!node) continue;
		const shift = timelineAnchorShift(sample.offset, node.getBoundingClientRect().top - containerTop);
		if (Math.abs(shift) >= 1) body.scrollTop += shift;
		return;
	}
}
/**
 * 滚到当前排列对应的分页端就直接取下一页，取代只靠面板标题旁按钮的手动翻页。
 *
 * 最新优先向更早翻页（列表末尾），最早优先向更新翻页（列表末尾）：两者的读取方向相反，
 * 所以按当前排序选择游标和触发判定。
 * @param event - 抽屉内容容器的滚动事件
 */
function loadPageWhenScrolled(event: Event) {
	const element = event.currentTarget as HTMLElement;
	const metrics = {
		newestFirst: state.newestFirst,
		scrollTop: element.scrollTop,
		clientHeight: element.clientHeight,
		scrollHeight: element.scrollHeight,
	};
	if (state.newestFirst) {
		if (state.loadingEarlier || !store.canLoadEarlier.value || !reachesTimelineEarlierEnd(metrics)) return;
		void store.loadEarlier();
		return;
	}
	if (state.loadingLater || !store.canLoadLater.value || !reachesTimelineNewerEnd(metrics)) return;
	void store.loadLater();
}
onMounted(() => {
	scrollBody = root.value?.closest<HTMLElement>(".ui-drawer__body") ?? null;
	if (!scrollBody) return;
	const body = scrollBody,
		listener = (event: Event) => {
			hideAnchorPreview();
			loadPageWhenScrolled(event);
			updateActiveUserAnchor(event.currentTarget as HTMLElement);
		};
	body.addEventListener("scroll", listener, { passive: true });
	stopScroll = () => body.removeEventListener("scroll", listener);
	void nextTick(() => updateActiveUserAnchor());
});
// 列表由抽屉的插槽承载，重新渲染发生在 UiDrawer 里，所以在这里按数据变化取锚点：
// pre 在 DOM 更新前记录位置，post 在更新后补回偏移。
watch(
	() => store.displayed.value,
	() => captureScrollAnchor(),
	{ flush: "pre" },
);
watch(
	() => store.displayed.value,
	() => restoreScrollAnchor(),
	{ flush: "post" },
);
// 分页、实时更新或排序都会改变用户消息的显示顺序，下一帧重新判定当前定位点。
watch(
	() => store.displayed.value,
	() => {
		void nextTick(() => updateActiveUserAnchor());
	},
	{ flush: "post" },
);
onBeforeUnmount(() => {
	stopScroll?.();
	scrollBody = null;
	scrollAnchor = [];
	if (locatedTimer !== null) clearTimeout(locatedTimer);
	store.dispose();
});
const tones = {
	assistant: { dot: "#409eff", tag: "blue", icon: "Bot" },
	user: { dot: "#67c23a", tag: "green", icon: "UserRound" },
	tool: { dot: "#e6a23c", tag: "gold", icon: "Wrench" },
	error: { dot: "#f56c6c", tag: "red", icon: "CircleAlert" },
	system: { dot: "#909399", tag: "default", icon: "Cog" },
	request: { dot: "#909399", tag: "default", icon: "Cog" },
};
function date(value: string) {
	const date = new Date(value);
	return Number.isFinite(date.getTime())
		? new Intl.DateTimeFormat(locale.value, {
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hour12: false,
			}).format(date)
		: value;
}
</script>
<template>
	<UiDrawer
		:open="open"
		width="min(1100px, calc(100vw - 32px))"
		class="session-simulation-drawer"
		:title="t('Session simulation')"
		@close="$emit('close')"
		><template #title
			><span class="session-simulation-title">{{ t("Session simulation") }}</span
			><span class="session-simulation-id">{{ sessionGroup.id }}</span></template
		>
		<div ref="root" data-testid="session-simulation-drawer" class="session-simulation">
			<div ref="summaryEl" class="session-simulation__summary">
				<div class="session-simulation__summary-row">
					<div class="session-simulation__stats">
						<span :title="keys.join('、') || t('No key recorded')"
							><UiLucideIcon name="KeyRound" :size="13" /><span>{{ keys.length > 1 ? t("Keys") : t("Key") }}</span
							><strong data-testid="session-simulation-keys" class="session-simulation__keys">{{
								keys.join("、") || "-"
							}}</strong></span
						><span
							><strong>{{ summary?.request_count ?? 0 }}</strong> {{ t("Requests") }}</span
						><span
							><strong>{{ summary?.event_count ?? store.combined.value.length }}</strong> {{ t("Timeline events") }}</span
						><span
							><strong>{{ (summary?.total_tokens ?? 0).toLocaleString() }}</strong> tokens</span
						><strong>{{ money(summary?.total_spend ?? 0) }}</strong
						><strong>{{ (summary?.duration_seconds ?? 0).toFixed(2) }}s</strong>
					</div>
					<div class="ld-inline">
						<UiTag v-if="state.streaming && state.newestFirst" color="processing" data-testid="session-simulation-streaming">{{
							t("Live updates")
						}}</UiTag>
						<UiTag
							v-if="
								state.newestFirst &&
								(summary?.in_progress_request_count ?? state.response?.active_requests?.length ?? 0) > 0
							"
							color="blue"
							data-testid="session-simulation-in-progress"
							>{{ summary?.in_progress_request_count ?? state.response?.active_requests?.length }}
							{{ t("requests in progress") }}</UiTag
						><UiButton size="small" @click="store.setNewestFirst(!state.newestFirst)"
							><template #icon
								><UiIcon :name="state.newestFirst ? 'SortDescendingOutlined' : 'SortAscendingOutlined'" /></template
							>{{ state.newestFirst ? t("Newest first") : t("Oldest first") }}</UiButton
						>
					</div>
				</div>
				<div class="session-simulation__explanation">
					{{
						!state.newestFirst
							? t(
									"Oldest first: replays from the earliest request page by page; scroll to the bottom to load newer requests. Switching back to newest first restores live updates. View only; it never calls the model again.",
								)
							: state.lineageBranchId
								? t("This branch shows settled requests only.")
								: state.streaming
									? t(
											"Replays historical Spend Logs with live updates; in-progress requests fill in as pushes arrive. View only; it never calls the model again.",
										)
									: t("Replays historical Spend Logs. View only; it never calls the model again.")
					}}
				</div>
				<UiTabs
					v-if="branchItems.length > 1"
					class="session-simulation__branches"
					data-testid="session-simulation-branches"
					:model-value="store.activeBranchId.value"
					:items="branchItems"
					:label="t('Session branches')"
					@update:model-value="store.setBranch"
				/>
				<div
					v-if="lineageBranches.length || state.lineageBranchId"
					class="session-simulation__lineage"
					data-testid="session-simulation-lineage-branches"
				>
					<div class="session-simulation__lineage-title">
						<span>{{ t("Message-sequence branches") }} · {{ lineageBranches.length }}</span>
						<UiButton v-if="state.lineageBranchId" size="small" @click="store.setLineageBranch()">{{
							t("Show all branches")
						}}</UiButton>
					</div>
					<div class="session-simulation__lineage-list" role="group" :aria-label="t('Message-sequence branches')">
						<button
							v-for="{ branch, depth } in lineageBranches"
							:key="branch.branch_id"
							type="button"
							class="session-simulation__lineage-branch"
							:aria-pressed="state.lineageBranchId === branch.branch_id"
							:title="branch.branch_id"
							:style="{ paddingInlineStart: 8 + depth * 16 + 'px' }"
							@click="store.setLineageBranch(state.lineageBranchId === branch.branch_id ? undefined : branch.branch_id)"
						>
							<code>{{ depth ? "└ " : "" }}{{ shortLineageBranchId(branch.branch_id) }}</code>
							<span v-if="branch.parent_branch_id"
								>← {{ shortLineageBranchId(branch.parent_branch_id) }} · {{ t("Fork depth") }} {{ branch.base_depth }}</span
							>
							<strong>{{ branch.request_count }} {{ t("Requests") }}</strong>
						</button>
					</div>
				</div>
			</div>
			<nav v-if="userAnchors.length" class="session-timeline-nav" :aria-label="`用户消息快速定位（共 ${userAnchors.length} 条）`">
				<button
					v-for="(anchor, index) in userAnchors"
					:key="anchor.id"
					type="button"
					class="session-timeline-nav__item"
					:class="{ 'session-timeline-nav__item--active': activeUserEventId === anchor.id }"
					:aria-label="`跳转到第 ${index + 1} 条用户消息：${anchor.preview}`"
					:aria-current="activeUserEventId === anchor.id ? 'true' : undefined"
					:data-testid="`session-user-anchor-${index}`"
					@mouseenter="showAnchorPreview(anchor, $event)"
					@mouseleave="hideAnchorPreview"
					@focus="showAnchorPreview(anchor, $event)"
					@blur="hideAnchorPreview"
					@click="jumpToUserMessage(anchor.id)"
				>
					<span class="session-timeline-nav__tick" aria-hidden="true" />
				</button>
			</nav>
			<div v-if="anchorPreview" class="session-timeline-nav__preview" :style="{ top: anchorPreview.top + 'px' }" role="tooltip">
				<span class="session-timeline-nav__preview-meta">{{ t("User message ·") }} {{ date(anchorPreview.timestamp) }}</span>
				<span class="session-timeline-nav__preview-text">{{ anchorPreview.preview }}</span>
			</div>
			<div
				v-if="
					state.response?.window &&
					(store.canLoadEarlier.value || store.canLoadLater.value || state.earlier.length || state.later.length)
				"
				class="session-simulation__window"
				data-testid="session-simulation-window"
			>
				<span v-if="state.newestFirst"
					>{{ t("Long sessions load in windows: showing the most recent") }} {{ state.response.window.returned_requests }}
					{{ state.lineageBranchId ? t("requests (branch total") : t("requests (session total") }}
					{{ state.response.window.total_requests }} {{ t(")")
					}}{{ state.earlier.length ? t(", plus the earlier") + " " + state.earlier.length + " " + t("events") : "" }}</span
				><span v-else
					>{{ t("Long sessions load in windows: showing the earliest") }} {{ state.response.window.returned_requests }}
					{{ state.lineageBranchId ? t("requests (branch total") : t("requests (session total") }}
					{{ state.response.window.total_requests }} {{ t(")")
					}}{{ state.later.length ? t(", plus the newer") + " " + state.later.length + " " + t("events") : "" }}</span
				><span class="ld-inline"
					><span v-if="state.earlierError" class="ld-danger">{{ state.earlierError }}</span
					><span v-if="state.laterError" class="ld-danger">{{ state.laterError }}</span
					><UiButton
						v-if="store.canLoadEarlier.value"
						size="small"
						:loading="state.loadingEarlier"
						data-testid="session-simulation-load-earlier"
						@click="store.loadEarlier"
						>{{ t("Load earlier") }}</UiButton
					><UiButton
						v-if="store.canLoadLater.value"
						size="small"
						:loading="state.loadingLater"
						data-testid="session-simulation-load-later"
						@click="store.loadLater"
						>{{ t("Load more") }}</UiButton
					></span
				>
			</div>
			<div v-if="state.loading && !state.response" class="session-simulation__empty">
				<UiSpinner />{{ t("Loading Session history…") }}
			</div>
			<div v-else-if="state.error && !state.response" class="session-simulation__error">
				<UiAlert type="error" :title="t('Failed to load the Session simulation')"
					>{{ state.error
					}}<template #action
						><UiButton size="small" :loading="state.refreshing" @click="store.refresh">{{ t("Retry") }}</UiButton></template
					></UiAlert
				>
			</div>
			<div v-else-if="!displayedEvents.length" class="session-simulation__empty">
				<UiEmptyState :description="t('No historical sessions')" />
			</div>
			<div v-else class="session-timeline" :class="{ 'session-timeline--with-nav': userAnchors.length > 0 }">
				<div class="session-timeline__line" />
				<div
					v-for="(item, index) in displayedEvents"
					:key="item.id"
					class="session-timeline__event"
					:class="{
						'session-timeline__event--last': index === displayedEvents.length - 1,
						'session-timeline__event--user': item.role === 'user',
						'session-timeline__event--located': locatedUserEventId === item.id,
					}"
					:data-event-id="item.id"
				>
					<div
						class="session-timeline__dot"
						:style="{
							borderColor: item.role === 'user' ? tones[item.role].dot : 'transparent',
							background: item.role === 'user' ? '#fff' : tones[item.role].dot,
						}"
					>
						<span v-if="item.role !== 'user'" />
					</div>
					<div class="session-timeline__event-body">
						<div class="session-timeline__event-header">
							<span>{{ date(item.timestamp) }}</span
							><UiTag :color="tones[item.role].tag"
								><UiLucideIcon :name="tones[item.role].icon" :size="13" />{{ eventLabel(item) }}</UiTag
							><UiTag v-if="item.context_transition" color="blue">{{
								item.context_transition === "source" ? t("Context compacted") : t("Resumed after compaction")
							}}</UiTag
							><UiTag v-if="item.internal_call" color="purple"
								>{{ t("Built-in capability ·") }} {{ item.builtin_capability ?? "unknown" }}</UiTag
							><UiTag v-if="item.private_tool_call" color="blue">{{ t("Model-initiated") }}</UiTag
							><UiTag v-if="item.status === 'in_progress'" color="processing">{{ t("In progress") }}</UiTag
							><ModelName v-if="item.model" class="session-timeline__model" :model="item.model" :size="14" :title="item.model"
								><span class="session-timeline__model-name">{{ item.model }}</span></ModelName
							><button
								type="button"
								class="session-timeline__log-link"
								:title="t('View Log') + ' ' + item.request_id"
								:aria-label="t('View Log') + ' ' + item.request_id"
								@click="$emit('open-log', item)"
							>
								{{ item.request_id }}
							</button>
						</div>
						<div
							:class="item.role === 'tool' ? '' : 'session-timeline__content'"
							:style="{ borderColor: item.role === 'error' ? '#fecaca' : undefined }"
						>
							<div v-if="item.auxiliary" class="ld-inline">
								<UiTag v-if="item.status === 'failure'" color="red">{{ t("Failed") }}</UiTag>
								<UiTag v-else-if="item.status === 'aborted'" color="orange">{{ t("Aborted") }}</UiTag>
								<span>{{ item.auxiliary.total_tokens.toLocaleString() }} {{ t("Tokens") }}</span>
								<strong>{{ money(item.auxiliary.spend) }}</strong>
								<UiButton size="small" @click="$emit('open-log', item)">{{ t("View Log") }}</UiButton>
							</div>
							<SessionTimelineLazyContentComponent v-else :item="item" />
						</div>
					</div>
				</div>
			</div></div
	></UiDrawer>
</template>
