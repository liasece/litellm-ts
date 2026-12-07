import { reactive } from "vue";
import { modelsApi } from "../api/ModelsApi";
import { extractMeaningfulHealthError, normalizeHealthErrorPayload } from "../logic/ModelHealthErrorLogic";
import { modelRecord, modelString, type ModelHealthStatus, type ModelHealthResponse } from "../support/ModelModels";
export const defaultModelHealth = (): ModelHealthStatus => ({ status: "none", lastCheck: "None", lastSuccess: "None", loading: false });
/** 快照里别名聚合条目用这个前缀与部署 id 区分，与后端 `alias:<name>` 的写法一致。 */
const ALIAS_SNAPSHOT_PREFIX = "alias:";
/** 运行态只用到这三个接口；声明成窄接口后，store 不依赖 modelsApi 的其余部分，测试也不必伪造整套 API。 */
export interface ModelHealthApi {
	fetchLatestHealth(): Promise<Record<string, unknown>>;
	checkModelHealth(id?: string): Promise<ModelHealthResponse>;
	checkModelGroupHealth(name: string): Promise<ModelHealthResponse>;
}
/**
 * 模型列表的运行态。
 *
 * 列表里同时有两类行：部署行和别名行。部署行按 `model_info.id` 精确探测一个部署；别名行
 * 没有自己的部署，只能按请求名探测它当前解析到的全部目标，状态因此是「整条别名可用吗」，
 * 任一目标失败即不健康——这和 `/health?model=` 写进快照的聚合语义一致。
 *
 * 别名快照的键是 `alias:<name>`，部署的是 `<id>`，所以 hydrate 要按别名集合决定读哪个键；
 * 「全部检查」只覆盖部署（`/health` 不带参数不探测别名），别名行保持上一次检查结果。
 */
export function createModelHealthStore(api: ModelHealthApi = modelsApi) {
	const state = reactive({ statuses: {} as Record<string, ModelHealthStatus>, error: "", allLoading: false });
	let ids = new Set<string>(),
		aliases = new Set<string>(),
		generation = 0,
		disposed = false;
	/**
	 * @param known - 列表里出现的行 id（部署 model_info.id 或别名名）
	 * @param aliasNames - 其中哪些是别名；不在 known 里的会被丢掉，隐藏别名不进入列表也不用建状态
	 */
	function initialize(known: readonly string[], aliasNames: readonly string[] = []) {
		ids = new Set(known.filter(Boolean));
		aliases = new Set(aliasNames.filter((name) => ids.has(name)));
		state.statuses = Object.fromEntries([...ids].map((id) => [id, state.statuses[id] ?? defaultModelHealth()]));
		generation++;
	}
	async function hydrate() {
		const current = generation;
		try {
			const latest = await api.fetchLatestHealth();
			if (disposed || current !== generation) return;
			for (const [key, value] of Object.entries(modelRecord(latest.latest_health_checks))) {
				const id =
					key.startsWith(ALIAS_SNAPSHOT_PREFIX) && aliases.has(key.slice(ALIAS_SNAPSHOT_PREFIX.length))
						? key.slice(ALIAS_SNAPSHOT_PREFIX.length)
						: key;
				if (!ids.has(id)) continue;
				const check = modelRecord(value),
					checked = modelString(check.checked_at);
				const status = check.status === "healthy" || check.status === "unhealthy" ? check.status : "unknown";
				const fullError = check.error_message == null ? undefined : normalizeHealthErrorPayload(check.error_message);
				state.statuses[id] = {
					status,
					lastCheck: checked ? new Date(checked).toLocaleString() : "None",
					lastSuccess:
						status === "healthy" && checked ? new Date(checked).toLocaleString() : state.statuses[id]?.lastSuccess || "None",
					loading: false,
					error: fullError ? extractMeaningfulHealthError(fullError) : undefined,
					fullError,
					successResponse: status === "healthy" ? check : undefined,
				};
			}
		} catch {
			/* Legacy health history is optional. */
		}
	}
	function apply(response: ModelHealthResponse, targets: ReadonlySet<string>) {
		const now = new Date().toLocaleString();
		for (const id of targets)
			if (ids.has(id)) state.statuses[id] = { ...(state.statuses[id] ?? defaultModelHealth()), loading: false, status: "none" };
		for (const endpoint of response.healthy_endpoints ?? []) {
			const id = modelString(endpoint.model_id);
			if (!targets.has(id) || !ids.has(id)) continue;
			state.statuses[id] = { status: "healthy", lastCheck: now, lastSuccess: now, loading: false, successResponse: endpoint };
		}
		for (const endpoint of response.unhealthy_endpoints ?? []) {
			const id = modelString(endpoint.model_id);
			if (!targets.has(id) || !ids.has(id)) continue;
			const fullError = normalizeHealthErrorPayload(endpoint.error);
			state.statuses[id] = {
				...(state.statuses[id] ?? defaultModelHealth()),
				status: "unhealthy",
				lastCheck: now,
				loading: false,
				error: extractMeaningfulHealthError(fullError),
				fullError,
			};
		}
	}
	/**
	 * 别名的聚合状态。
	 *
	 * `/health?model=<alias>` 返回的是目标部署的探测结果，端点的 `model_id` 是部署 id，
	 * 按 id 写会把结果落到别的行上，所以这里整体折成一条挂在别名名下：任一目标失败即
	 * 不健康（请求走这个别名迟早会撞上它），原因取第一个失败目标的首条错误。
	 * @param alias - 别名名
	 * @param response - 该别名解析到的全部目标部署的探测结果
	 */
	function applyAlias(alias: string, response: ModelHealthResponse) {
		const now = new Date().toLocaleString(),
			previous = state.statuses[alias] ?? defaultModelHealth(),
			firstFailure = (response.unhealthy_endpoints ?? [])[0];
		if (firstFailure !== undefined) {
			const fullError = normalizeHealthErrorPayload(modelRecord(firstFailure).error);
			state.statuses[alias] = {
				...previous,
				status: "unhealthy",
				lastCheck: now,
				loading: false,
				error: extractMeaningfulHealthError(fullError),
				fullError,
			};
			return;
		}
		state.statuses[alias] = {
			status: "healthy",
			lastCheck: now,
			lastSuccess: now,
			loading: false,
			successResponse: response,
		};
	}
	async function one(id: string) {
		if (!ids.has(id)) return;
		const current = generation,
			isAlias = aliases.has(id);
		state.error = "";
		state.statuses[id] = { ...(state.statuses[id] ?? defaultModelHealth()), loading: true, status: "checking" };
		try {
			// 别名按名字探测：后端把它解析到的全部部署一起检查，任何一个失败都算这条别名不健康。
			const response = isAlias ? await api.checkModelGroupHealth(id) : await api.checkModelHealth(id);
			if (disposed || current !== generation) return;
			if (response.healthy_count === 0 && response.unhealthy_count === 0) throw new Error("Health check returned no results");
			if (isAlias) applyAlias(id, response);
			else apply(response, new Set([id]));
		} catch (error) {
			if (disposed || current !== generation) return;
			const fullError = normalizeHealthErrorPayload(error);
			state.statuses[id] = {
				...(state.statuses[id] ?? defaultModelHealth()),
				status: "unhealthy",
				lastCheck: new Date().toLocaleString(),
				loading: false,
				error: extractMeaningfulHealthError(fullError),
				fullError,
			};
			state.error = error instanceof Error ? error.message : fullError;
		}
	}
	async function all() {
		// 不带参数的 /health 只遍历部署，别名行的状态留在各自「检查」按钮上。
		const targets = new Set([...ids].filter((id) => !aliases.has(id)));
		if (!targets.size) return false;
		const current = generation;
		state.error = "";
		state.allLoading = true;
		for (const id of targets) state.statuses[id] = { ...(state.statuses[id] ?? defaultModelHealth()), loading: true };
		try {
			const response = await api.checkModelHealth();
			if (disposed || current !== generation) return false;
			apply(response, targets);
			return true;
		} catch (error) {
			if (!disposed && current === generation) {
				for (const id of targets) state.statuses[id].loading = false;
				state.error = error instanceof Error ? error.message : normalizeHealthErrorPayload(error);
			}
			return false;
		} finally {
			if (!disposed && current === generation) state.allLoading = false;
		}
	}
	function dispose() {
		disposed = true;
		generation++;
	}
	return {
		state,
		initialize,
		hydrate,
		one,
		all,
		selected: (values: readonly string[]) => Promise.all(values.filter((id) => ids.has(id)).map(one)),
		dispose,
	};
}
export type ModelHealthStore = ReturnType<typeof createModelHealthStore>;
