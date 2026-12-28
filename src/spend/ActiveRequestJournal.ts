/**
 * 在途请求日志补写器。
 *
 * `LiteLLM_ActiveRequests` 里的行在请求结束前是日志详情页的唯一数据源。历史实现只在
 * 注册时写一次快照，导致「进行中」只能看到下游请求；provider / api_base / model_id /
 * 上游请求响应 / 路由解析链 / TTFT 都要等最终 SpendLog 才出现。
 *
 * 这里把「已经确定、后续不会再变、又不是流式临时内容」的字段在确定的那一刻补写进在途行：
 * - 路由解析（执行模型名、resolved_model_group、解析链、fallback 决策）：解析轨迹每推进
 *   一步就触发一次。alias 展开与 fallback 决策发生在发起上游请求之前，而且整条请求可能
 *   只有一次上游交换，不能等交换来触发；
 * - 上游交换（provider、api_base、model_id、上游请求与响应）：传输层记录后同步触发；
 * - 实际使用的上游账号：换号重试与凭据刷新不产生新的上游交换，账号变化单独触发一次；
 * - 首个 chunk 时间：流式端点观测到第一个 chunk 时触发一次。
 *
 * 所有补写都是幂等的小 UPDATE，串行执行且不向请求路径抛错：补写失败只影响这块实时展示，
 * 计费与最终 SpendLog 仍由 `trackSpendLog` 的落账事务独占。仍在变化的内容（聚合中的响应
 * 正文、最终 token 与费用）继续走原有的流式 checkpoint 与最终落账。
 */
declare global {
	namespace Express {
		interface Request {
			/**
			 * 在途日志补写器：请求登记后由 spend reservation 挂上，供流式路径补写 TTFT 等
			 * 「一旦确定就不再变化」的字段。数据库不支持 ActiveRequests 时为空。
			 *
			 * 挂在定义它的文件上而不是 `types/spend.ts`：后者被路由与 provider 广泛引用，
			 * 让它也依赖本文件会把仓储卷进「类型 → 记账 → 仓储」的环。
			 */
			activeRequestJournal?: ActiveRequestJournal;
		}
	}
}

import { isDeepStrictEqual } from "node:util";
import type { DrizzleDb } from "../core/db/Database";
import { createModuleLogger } from "../core/utils/logger";
import type { ActiveRequestUpstreamUpdate } from "../repositories/ActiveRequestRepository";
import { spendRepositoryFor } from "../repositories/SpendRepository";
import type { ModelResolutionTraceCollector } from "../router/ModelResolutionTrace";
import { copyModelResolutionChain, copyRoutingTrace } from "../router/ModelResolutionTrace";
import { mergeAppliedFeatures, snapshotAppliedFeatures } from "../router/AppliedFeatures";
import type { UpstreamAccountRef } from "../types/upstreamAccount";
import type { AppliedFeatureRecord } from "../types/spend";
import {
	getRecordedModelResolutionTrace,
	getRecordedUpstreamIdentity,
	observeUpstreamExchange,
	type UpstreamExchangeObserver,
} from "../router/UpstreamExchange";
import type { UpstreamLogContext } from "../types/upstreamLog";
import { buildSpendModelMapInformation, reconstructModelName, resolveFinalModelGroup } from "./log/SpendLogBuilder";
import {
	sanitizeSpendLogHeaders,
	sanitizeSpendLogPayload,
	sanitizeSpendLogResponsePayload,
	shouldStoreUpstreamLogsInSpendLogs,
} from "./log/SpendLogPrivacy";
import {
	ACTIVE_REQUEST_BLOCK_BUDGET_BYTES,
	encodeActiveRequestPayload,
	ensureActiveRequestBlocks,
	shouldDeduplicateSpendLogBlocks,
	spendLogBlockBytes,
} from "./SpendLogBlocks";
import { markSpendLogChanged } from "./spendLogChangeFeed";

const logger = createModuleLogger("ActiveRequestJournal");

/**
 * 把上游补写片段里的正文换成块引用，并写入缺失的块。
 *
 * 先落块再更新行：两次写入各自自动提交，块由内容寻址，重复写按冲突丢弃；反过来
 * （先更新行再落块）会让详情页短暂读到缺块占位。编码失败时回退为内联正文——补写
 * 失败只影响列表实时性，不能因此丢掉上游视图。
 * @param db - 数据库实例
 * @param patch - 待合并进 `proxy_server_request` 的片段
 */
async function encodeAndStoreActiveRequestPatch(db: DrizzleDb, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
	try {
		const encoding = encodeActiveRequestPayload(patch);
		const encodedPatch = encoding.proxyServerRequest;
		if (!isPlainRecord(encodedPatch)) {
			return patch;
		}
		if (spendLogBlockBytes(encoding.blocks) > ACTIVE_REQUEST_BLOCK_BUDGET_BYTES) {
			logger.warn("在途日志上游正文超过引用化预算，保留内联", { bytes: spendLogBlockBytes(encoding.blocks) });
			return patch;
		}
		if (encoding.blocks.length > 0) {
			await ensureActiveRequestBlocks(db, encoding.blocks);
		}
		return encodedPatch;
	} catch (error) {
		logger.warn("在途日志上游正文引用化失败，回退为内联", { error: error });
		return patch;
	}
}

/**
 * 仅接受非 null、非数组的对象。
 * @param value - 待判断的值
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 请求级在途日志补写器。
 */
export interface ActiveRequestJournal {
	/**
	 * 注册为当前请求作用域的上游交换观察者。
	 * @returns 不在请求作用域内时返回 false（后台任务、单元测试）
	 */
	observeUpstream(): boolean;
	/**
	 * 补写被推迟的请求正文。
	 *
	 * 只在登记行已经落库之后调用：登记的插入是重复请求的拦截点，正文是纯展示数据。
	 * 补写走同一条串行队列，所以正文一定晚于登记行的其它补写，不会被后来的上游片段覆盖。
	 * @param proxyServerRequestPatch - 待合并进 `proxy_server_request` 的片段（含已脱敏的 `body`）
	 */
	attachBody(proxyServerRequestPatch: Record<string, unknown>): void;
	/**
	 * 记录首个响应 chunk 的时间；重复调用只保留第一次。
	 * @param at - 观测时间，默认当前时间
	 */
	markCompletionStart(at?: Date): void;
	/**
	 * 写入并发排队状态；排队时显示「排队中」，拿到名额后恢复「进行中」。
	 *
	 * 与其它在途补写共用串行队列，保证「排队中」一定先于「进行中」落库。
	 * @param state - 并发状态
	 */
	setConcurrencyState(state: "queued" | "in_progress"): Promise<void>;
	/**
	 * 等待已排队的补写落库，用于测试与优雅关闭。
	 */
	flush(): Promise<void>;
}

/**
 * 构建写进在途行 metadata 的路由信息，形状与最终 SpendLog 的 metadata 一致。
 * @param trace - 当前路由解析轨迹
 * @param features - 请求级能力账本快照；省略表示这次落账不记录能力标记
 * @returns 尚未产生任何路由信息时为空对象
 */
export function buildActiveRequestRoutingPatch(
	trace: ModelResolutionTraceCollector | undefined,
	features?: readonly AppliedFeatureRecord[],
): Record<string, unknown> {
	if (trace === undefined) {
		return {};
	}
	const patch: Record<string, unknown> = {};
	// 在途行与结算行同一份口径：现场记录的能力 + 由路由轨迹派生的 fallback，
	// 这样流式请求进行中就能看到图标，而不是等结算后才出现。
	const appliedFeatures = mergeAppliedFeatures(features, trace.routingTrace);
	if (appliedFeatures !== undefined) {
		patch["applied_features"] = appliedFeatures;
	}
	const modelResolutionChain = copyModelResolutionChain(trace);
	if (modelResolutionChain !== undefined) {
		patch["model_resolution_chain"] = modelResolutionChain;
	}
	const routingTrace = copyRoutingTrace(trace);
	if (routingTrace !== undefined) {
		patch["routing_trace"] = routingTrace;
	}
	if (trace.fallbackModels.length > 0) {
		patch["fallback_models"] = [...trace.fallbackModels];
	}
	return patch;
}

/**
 * 构建写进在途行 `proxy_server_request` 的上游片段，脱敏规则与最终 SpendLog 一致。
 * @param context - 传输层记录的上游交换
 */
export function buildActiveRequestUpstreamPatch(context: UpstreamLogContext): Record<string, unknown> {
	const patch: Record<string, unknown> = {
		upstream_request: sanitizeSpendLogPayload({
			...context.request,
			headers: sanitizeSpendLogHeaders(context.request.headers),
		}),
	};
	if (context.response !== undefined) {
		patch["upstream_response"] = sanitizeSpendLogResponsePayload({
			...context.response,
			headers: sanitizeSpendLogHeaders(context.response.headers),
		});
	}
	return patch;
}

/**
 * 取当前轨迹已经解析到的最终公共模型组，口径与结算行完全一致。
 *
 * 与 `resolveFinalModelGroup` 共用同一份输入（当前 fallback 深度、fallback 链、解析链），
 * 因此在途期间显示的名字不会在结算时又变一次。轨迹还没推进时返回 undefined，让调用方
 * 区分「还没解析」与「解析结果就是请求名」。
 * @param trace - 当前路由解析轨迹
 * @param modelGroup - 客户端请求的公开名称
 * @returns 尚未产生解析轨迹时返回 undefined
 */
function resolveActiveRequestModelGroup(trace: ModelResolutionTraceCollector | undefined, modelGroup: string): string | undefined {
	if (trace === undefined) {
		return undefined;
	}
	return resolveFinalModelGroup({
		modelGroup: modelGroup,
		attemptedRetries: trace.fallbackDepth,
		fallbackModels: trace.fallbackModels,
		modelResolutionChain: copyModelResolutionChain(trace),
	});
}

/**
 * 上游交换的路由签名：只在真正推进时补写，重试同一部署不重复写库。
 *
 * 账号身份也计入签名：换号重试常常只有 credential 变了，URL、模型、状态码和路由轨迹
 * 完全一样；不把账号算进来，在途行会一直挂着上一轮失败账号的归因。
 * @param context - 传输层记录的上游交换
 * @param trace - 当前路由解析轨迹
 * @param family - The model family in the transformed request.
 */
function upstreamSignature(
	context: UpstreamLogContext,
	trace: ModelResolutionTraceCollector | undefined,
	family: string | null | undefined,
): string {
	const account = context.upstreamAccount;
	return [
		context.request.url,
		context.spendInfo?.customLlmProvider,
		context.spendInfo?.modelId,
		context.spendInfo?.deploymentModel,
		family,
		context.response?.status_code ?? "",
		account === undefined ? "" : account.kind + ":" + account.id,
		trace?.fallbackDepth ?? 0,
		trace?.routingTrace.length ?? 0,
		trace?.entries.length ?? 0,
	].join("\u0000");
}

/**
 * 路由解析补写的签名：解析结果、解析进度与当前账号。
 *
 * 与上游交换分开去重：一次路由推进之后可能还会来一次同一路由上的上游交换，那时必须
 * 再写一次 provider / model_id；反过来，同一次解析被重复发布（endpoint 重新发布同一容器）
 * 也不能反复刷同一行。
 * @param resolvedModelGroup - 本次解析到的最终公共模型组
 * @param trace - 当前路由解析轨迹
 * @param account - 当前实际使用的上游账号
 */
function routingSignature(
	resolvedModelGroup: string,
	trace: ModelResolutionTraceCollector,
	account: UpstreamAccountRef | undefined,
): string {
	return [
		resolvedModelGroup,
		trace.fallbackDepth,
		trace.routingTrace.length,
		trace.entries.length,
		account === undefined ? "" : account.kind + ":" + account.id,
	].join("\u0000");
}

/**
 * 创建请求级补写器。
 * @param db - Drizzle 数据库实例
 * @param requestId - 在途行的 request_id
 * @param modelGroup - 与在途行一起登记的公开请求名。
 */
export function createActiveRequestJournal(db: DrizzleDb, requestId: string, modelGroup: string): ActiveRequestJournal {
	let queue: Promise<void> = Promise.resolve();
	let lastUpstreamSignature: string | undefined;
	let lastRoutingSignature: string | undefined;
	let dispatched: { snapshot: unknown; encoded: unknown } | undefined;
	let completionStartRequested = false;

	const enqueue = (task: () => Promise<void>): Promise<void> => {
		const next = queue.then(task).catch((error: unknown) => {
			logger.warn("在途日志补写失败", { error: error, requestId: requestId });
		});
		queue = next;
		return next;
	};

	const writeRouting = async (resolvedModelGroup: string, routingPatch: Record<string, unknown>): Promise<void> => {
		const written = await spendRepositoryFor(db).appendActiveRequestUpstreamExchange(db, requestId, {
			metadataPatch: routingPatch,
			modelName: reconstructModelName(modelGroup, undefined, resolvedModelGroup, resolvedModelGroup !== modelGroup),
			updatedAt: new Date(),
		});
		if (written) {
			markSpendLogChanged();
		}
	};

	const writeUpstream = async (
		context: UpstreamLogContext,
		routingPatch: Record<string, unknown>,
		fallbackOccurred: boolean,
	): Promise<void> => {
		const spendInfo = context.spendInfo;
		const storeUpstreamLogs = await shouldStoreUpstreamLogsInSpendLogs().catch(() => false);
		const upstreamPatch = storeUpstreamLogs ? buildActiveRequestUpstreamPatch(context) : {};
		const update: {
			spendInfo?: ActiveRequestUpstreamUpdate["spendInfo"];
			proxyServerRequestPatch?: Record<string, unknown>;
			metadataPatch?: Record<string, unknown>;
			upstreamAccount?: UpstreamAccountRef;
			updatedAt: Date;
		} = { updatedAt: new Date() };
		if (context.upstreamAccount !== undefined) {
			// 账号与上游交换一起落库：这是「在途期间哪条请求挂在哪个账号上」的唯一来源，
			// 结算后才换成 SpendLogs 的关联表。
			update.upstreamAccount = context.upstreamAccount;
		}
		if (spendInfo) {
			// `model` 与最终 SpendLog 同义：部署选定后即为实际执行模型（含 fallback 归因），
			// 请求时的公开名继续保留在 `model_group`。否则进行中的行只显示请求别名，
			// 请求结束后才换成真实模型，同一个请求在列表里前后显示不同的名字。
			update.spendInfo = {
				customLlmProvider: spendInfo.customLlmProvider,
				apiBase: spendInfo.apiBase,
				modelId: spendInfo.modelId,
				model: reconstructModelName(modelGroup, spendInfo.customLlmProvider, spendInfo.deploymentModel, fallbackOccurred),
			};
		}
		// 发出和收到响应各记录一次。只在这两次补写之间保留脱敏快照，防止重试或
		// 原地改写复用错误的块。即使首次补写早于登记行，第二次仍要带齐引用。
		const previous = dispatched;
		dispatched = undefined;
		if (storeUpstreamLogs && (await shouldDeduplicateSpendLogBlocks())) {
			const snapshot = upstreamPatch.upstream_request;
			if (context.response && previous && isDeepStrictEqual(previous.snapshot, snapshot)) {
				const response = await encodeAndStoreActiveRequestPatch(db, { upstream_response: upstreamPatch.upstream_response });
				update.proxyServerRequestPatch = { ...response, upstream_request: previous.encoded };
			} else {
				const patch = await encodeAndStoreActiveRequestPatch(db, upstreamPatch);
				update.proxyServerRequestPatch = patch;
				if (!context.response && patch !== upstreamPatch) {
					dispatched = { snapshot: snapshot, encoded: patch.upstream_request };
				}
			}
		} else if (storeUpstreamLogs) {
			update.proxyServerRequestPatch = upstreamPatch;
		}
		if (Object.keys(routingPatch).length > 0) {
			update.metadataPatch = routingPatch;
		}
		const written = await spendRepositoryFor(db).appendActiveRequestUpstreamExchange(db, requestId, update);
		if (written) {
			markSpendLogChanged();
		}
	};

	/**
	 * 把已经确定的路由事实补写进在途行。
	 *
	 * 这是 alias 展开、Model Override 与 fallback 决策的唯一写入口：这些事实在发起上游
	 * 请求之前就已确定，整条请求也可能只有一次交换甚至没有交换（订阅 /responses），
	 * 等交换来触发就会让行一直停在客户端请求的别名上。
	 * @param trace - 当前路由解析轨迹
	 * @param resolvedModelGroup - 本次解析到的最终公共模型组
	 * @param account - 当前实际使用的上游账号
	 * @returns 是否需要排队写入（签名没变时不写）
	 */
	const noteRouting = (
		trace: ModelResolutionTraceCollector | undefined,
		resolvedModelGroup: string | undefined,
		account: UpstreamAccountRef | undefined,
	): { routingPatch: Record<string, unknown> } | undefined => {
		if (trace === undefined || resolvedModelGroup === undefined) {
			return undefined;
		}
		// 端点建立轨迹时会立即发布一次空容器，之后每次追加再发布。空容器没有任何可写的
		// 事实，跳过它，否则每个请求一进网关就多一次空 UPDATE。
		if (trace.entries.length === 0 && trace.routingTrace.length === 0 && trace.fallbackModels.length === 0) {
			return undefined;
		}
		const signature = routingSignature(resolvedModelGroup, trace, account);
		if (signature === lastRoutingSignature) {
			return undefined;
		}
		lastRoutingSignature = signature;
		const routingPatch = buildActiveRequestRoutingPatch(trace, snapshotAppliedFeatures());
		// 在途行没有 resolved_model_group 列，靠 metadata 携带：列表读取方与
		// `reapExpired` 的回收语句都按 `metadata ->> 'resolved_model_group'` 取值。
		routingPatch["resolved_model_group"] = resolvedModelGroup;
		return { routingPatch: routingPatch };
	};

	const observer: UpstreamExchangeObserver = (context: UpstreamLogContext | undefined): void => {
		const trace = getRecordedModelResolutionTrace();
		const routing = noteRouting(trace, resolveActiveRequestModelGroup(trace, modelGroup), getRecordedUpstreamIdentity()?.account);
		if (context === undefined || (context.spendInfo === undefined && context.response === undefined)) {
			// 还没有任何上游交换：本次只补写路由事实（执行模型名与解析链）。
			// provider / api_base / model_id 仍然没有可写的事实，不能借路由补写把它们写成空串。
			if (routing !== undefined) {
				const resolved = routing.routingPatch["resolved_model_group"];
				if (typeof resolved === "string") {
					enqueue(() => writeRouting(resolved, routing.routingPatch));
				}
			}
			return;
		}
		const info = context.spendInfo;
		const modelMap = info
			? buildSpendModelMapInformation(modelGroup, info.modelId, info.deploymentModel, context.request.body)
			: undefined;
		const signature = upstreamSignature(context, trace, modelMap?.model_map_value?.model_family);
		if (signature === lastUpstreamSignature) {
			return;
		}
		lastUpstreamSignature = signature;
		const routingPatch = routing?.routingPatch ?? buildActiveRequestRoutingPatch(trace, snapshotAppliedFeatures());
		if (modelMap) {
			routingPatch["model_map_information"] = modelMap;
		}
		const resolved = routingPatch["resolved_model_group"] ?? resolveActiveRequestModelGroup(trace, modelGroup);
		if (typeof resolved === "string") {
			// 交换与解析是同一行事实的两个来源，谁先确定谁补写；这里补齐交换路径上
			// 尚未写过的 resolved_model_group，避免结算前后名字不一致。
			routingPatch["resolved_model_group"] = resolved;
		}
		enqueue(() => writeUpstream(context, routingPatch, (trace?.fallbackDepth ?? 0) > 0));
	};

	const writeBody = async (proxyServerRequestPatch: Record<string, unknown>): Promise<void> => {
		const patch = (await shouldDeduplicateSpendLogBlocks())
			? await encodeAndStoreActiveRequestPatch(db, proxyServerRequestPatch)
			: proxyServerRequestPatch;
		const written = await spendRepositoryFor(db).appendActiveRequestUpstreamExchange(db, requestId, {
			proxyServerRequestPatch: patch,
			updatedAt: new Date(),
		});
		if (written) {
			markSpendLogChanged();
		}
	};

	return {
		observeUpstream: (): boolean => observeUpstreamExchange(observer),
		attachBody: (proxyServerRequestPatch: Record<string, unknown>): void => {
			enqueue(() => writeBody(proxyServerRequestPatch));
		},
		markCompletionStart: (at: Date = new Date()): void => {
			if (completionStartRequested) {
				return;
			}
			completionStartRequested = true;
			enqueue(async (): Promise<void> => {
				await spendRepositoryFor(db).markActiveRequestCompletionStart(db, requestId, at);
				markSpendLogChanged();
			});
		},
		setConcurrencyState: (state: "queued" | "in_progress"): Promise<void> =>
			enqueue(async (): Promise<void> => {
				const written = await spendRepositoryFor(db).setActiveRequestConcurrencyState(db, requestId, state, new Date());
				if (written) {
					markSpendLogChanged();
				}
			}),
		flush: (): Promise<void> => queue,
	};
}
