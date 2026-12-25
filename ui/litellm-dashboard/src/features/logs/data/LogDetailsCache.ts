import type { LogsApi } from "./LogsData";
import { sessionSignal } from "../../gateway/data/SessionScope";
import { isLogDetailPatch } from "./LogDetailsPayloadData";
import { isActiveLogStatus } from "../logic/LogsIdentityLogic";
import type { LogDetailsPayload } from "../logic/LogDetailsMergeLogic";
import type { LogEntry } from "../support/LogsModels";
/** 未结算详情仍会被流式补写，只做短缓存；已结算详情不再变化，可长期复用。 */
const IN_PROGRESS_CACHE_TIME_MS = 10 * 1000;
const MAX_CACHE_ENTRIES = 60;
interface DetailCacheEntry {
	payload: LogDetailsPayload;
	expires: number;
}
export function createLogDetailsCache(api: Partial<Pick<LogsApi, "detailsBatch">>, now: () => number) {
	const owner = sessionSignal();
	const controller = new AbortController();
	let disposed = false;
	const cache = new Map<string, DetailCacheEntry>();
	const prefetching = new Set<string>();
	const keyFor = (requestId: string, nextStartDate: string) => JSON.stringify([requestId, nextStartDate]);
	function hasDetailData(payload: LogDetailsPayload): boolean {
		return payload !== null && Object.keys(payload).some((field) => field !== "request_id");
	}
	/**
	 * 写入详情缓存。
	 *
	 * 已结算详情是只读映射，不设过期；在途详情仍会变化，只保留一个轮询周期的短缓存，
	 * 避免 J/K 来回切换时重复读，也不会把半成品当成最终结果。
	 */
	function remember(payload: LogDetailsPayload, requestId: string | undefined, nextStartDate: string) {
		// 空串代表“开区间起点”，仍是有效缓存维度；只有 undefined 才表示没有上下文。
		if (owner.aborted || disposed || !requestId || nextStartDate === undefined || !hasDetailData(payload)) return;
		const cacheKey = keyFor(requestId, nextStartDate);
		cache.delete(cacheKey);
		cache.set(cacheKey, {
			payload,
			expires: isActiveLogStatus(payload?.status) ? now() + IN_PROGRESS_CACHE_TIME_MS : Number.POSITIVE_INFINITY,
		});
		while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value ?? "");
	}
	function readCache(requestId: string, nextStartDate: string): LogDetailsPayload | undefined {
		const cacheKey = keyFor(requestId, nextStartDate);
		if (disposed || owner.aborted) return undefined;
		const entry = cache.get(cacheKey);
		if (!entry) return undefined;
		if (entry.expires <= now()) {
			cache.delete(cacheKey);
			return undefined;
		}
		// Map 的插入顺序就是 LRU 顺序：命中后移到末尾，淘汰时从最旧开始。
		cache.delete(cacheKey);
		cache.set(cacheKey, entry);
		return entry.payload;
	}
	async function prefetch(rows: readonly LogEntry[], nextStartDate: string, excludeRequestId?: string): Promise<void> {
		const batch = api.detailsBatch;
		if (owner.aborted || disposed || !batch) return;
		const missing: { request_id: string; start_date?: string }[] = [];
		const seen = new Set<string>();
		for (const row of rows) {
			const requestId = row.request_id;
			if (
				!requestId ||
				requestId === excludeRequestId ||
				seen.has(requestId) ||
				prefetching.has(keyFor(requestId, nextStartDate)) ||
				readCache(requestId, nextStartDate)
			)
				continue;
			seen.add(requestId);
			missing.push(nextStartDate ? { request_id: requestId, start_date: nextStartDate } : { request_id: requestId });
		}
		for (let offset = 0; offset < missing.length; offset += 100) {
			const chunk = missing.slice(offset, offset + 100);
			for (const request of chunk) prefetching.add(keyFor(request.request_id, nextStartDate));
			try {
				if (owner.aborted || disposed) return;
				const payloads = await batch(chunk, controller.signal);
				for (const payload of payloads) {
					if (!isLogDetailPatch(payload)) continue;
					const requestId = typeof payload.request_id === "string" ? payload.request_id : "";
					if (seen.has(requestId) && !readCache(requestId, nextStartDate)) remember(payload, requestId, nextStartDate);
				}
			} catch {
				// 预取失败不影响当前详情；选中该行时 bind 会走单条接口重试。
			} finally {
				for (const request of chunk) prefetching.delete(keyFor(request.request_id, nextStartDate));
			}
		}
	}
	function dispose() {
		disposed = true;
		controller.abort();
		cache.clear();
		prefetching.clear();
	}
	return { readCache, remember, prefetch, dispose };
}
