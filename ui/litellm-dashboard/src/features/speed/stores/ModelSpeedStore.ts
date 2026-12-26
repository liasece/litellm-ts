import { shallowReactive } from "vue";
import { modelSpeed } from "../data/ModelSpeedData";
import { normalizeSpeedSaturationTps, resolveSpeedRange, SPEED_FULL_SATURATION_TPS } from "../logic/ModelSpeedLogic";
import type { ModelSpeedReport, SpeedApi } from "../support/SpeedModels";
import notificationManager from "../../notifications/logic/NotificationManager";
import { HttpApiError } from "../../platform/support/HttpApiErrorSupport";

const SATURATION_STORAGE_KEY = "speedColorSaturationTps";

function readStoredSaturation(): number {
	try {
		if (typeof window === "undefined") return SPEED_FULL_SATURATION_TPS;
		return normalizeSpeedSaturationTps(window.localStorage.getItem(SATURATION_STORAGE_KEY));
	} catch {
		/* 浏览器禁用存储时只影响设置是否记住，不影响页面使用默认值 */
		return SPEED_FULL_SATURATION_TPS;
	}
}

function persistSaturation(value: number): void {
	try {
		if (typeof window !== "undefined") window.localStorage.setItem(SATURATION_STORAGE_KEY, String(value));
	} catch {
		/* 隐私模式或存储配额不足时不阻断图表设置 */
	}
}

export function createModelSpeedStore(api: SpeedApi = modelSpeed) {
	let timezone = "UTC";
	try {
		timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	} catch {
		/* UTC fallback */
	}
	const state = shallowReactive({
		// 默认看最近 24 小时：速度数据时效性强，先给当天概况，用户再按需放宽区间。
		rangeDays: 1,
		range: resolveSpeedRange(1, timezone),
		timezone,
		query: "",
		/** 颜色饱和上限，保存在当前浏览器；图表、图例和卡片共用同一个值。 */
		saturationTps: readStoredSaturation(),
		data: null as ModelSpeedReport | null,
		loading: true,
		error: null as Error | null,
	});
	const cache = new Map<string, { data: ModelSpeedReport; at: number }>();
	let generation = 0,
		disposed = false,
		initialized = false,
		controller: AbortController | null = null,
		activeKey: string | null = null;
	async function load(force = false) {
		const key = JSON.stringify([state.range, state.timezone]),
			cached = cache.get(key);
		if (!force && activeKey === key && controller && !controller.signal.aborted) return;
		const current = ++generation;
		controller?.abort();
		controller = null;
		activeKey = null;
		if (!force && cached && Date.now() - cached.at < 60000) {
			state.data = cached.data;
			state.loading = false;
			state.error = null;
			return;
		}
		controller = new AbortController();
		const request = controller;
		activeKey = key;
		state.data = cached?.data ?? null;
		state.error = null;
		state.loading = !state.data;
		try {
			for (let attempt = 0; attempt < 4; attempt++) {
				if (disposed || current !== generation || request.signal.aborted) return;
				try {
					const data = await api({ ...state.range, timezone: state.timezone }, request.signal);
					if (disposed || current !== generation) return;
					cache.set(key, { data, at: Date.now() });
					state.data = data;
					state.error = null;
					state.loading = false;
					return;
				} catch (error: unknown) {
					if (disposed || current !== generation || request.signal.aborted) return;
					if (error instanceof HttpApiError) notificationManager.fromBackend(error.message);
					if (attempt === 3) {
						state.error = error instanceof Error ? error : new Error(String(error));
						state.loading = false;
						return;
					}
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, Math.min(1000 * 2 ** attempt, 30000));
						request.signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								resolve();
							},
							{ once: true },
						);
					});
				}
			}
		} finally {
			if (controller === request) {
				controller = null;
				activeKey = null;
			}
		}
	}
	function setRange(days: number) {
		state.rangeDays = days;
		state.range = resolveSpeedRange(days, timezone);
		void load();
	}
	function setSaturationTps(value: number | null) {
		const next = normalizeSpeedSaturationTps(value);
		if (next === state.saturationTps) return;
		state.saturationTps = next;
		persistSaturation(next);
	}
	function focus() {
		if (document.visibilityState === "visible") void load();
	}
	function initialize() {
		if (disposed || initialized) return;
		initialized = true;
		window.addEventListener("focus", focus);
		document.addEventListener("visibilitychange", focus);
		void load();
	}
	function dispose() {
		disposed = true;
		generation++;
		controller?.abort();
		if (initialized) {
			window.removeEventListener("focus", focus);
			document.removeEventListener("visibilitychange", focus);
			initialized = false;
		}
	}
	return { state, initialize, setRange, setSaturationTps, load, dispose };
}
