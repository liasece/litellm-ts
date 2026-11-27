/**
 * 上游模型信息的进程级入口。
 *
 * 服务实例由容器创建（需要数据库与账号仓库），但模型信息合并、费用兜底和请求侧上限
 * 校验分散在 Router、ModelsEndpoint、bridge 等模块里。与其把这些构造器逐层改签名，
 * 这里保留一个进程级引用：容器建好后注册，其他模块按需取用；未注册时（例如单元测试
 * 或只读工具）所有调用都返回 undefined，行为与没有该功能时完全一致。
 */

import type { SubscriptionSource } from "../types";
import type { UpstreamModelMetadata, UpstreamModelMetaRecord } from "./types";
import type { UpstreamModelRef } from "./lookup";

/**
 * 进程级入口需要的最小服务面。
 *
 * 只声明被别处用到的三个读取方法：容器注册真实服务，测试可以注册同形状的桩，
 * 不必构造带仓库与定时器的完整服务。
 */
export interface UpstreamModelInfoLookup {
	/** 读取缓存记录（含状态与原始条目）。 */
	get(source: SubscriptionSource, modelId: string): UpstreamModelMetaRecord | undefined;
	/** 读取成功记录。 */
	record(source: SubscriptionSource, modelId: string): UpstreamModelMetaRecord | undefined;
	/** 读取归一化元信息。 */
	metadata(source: SubscriptionSource, modelId: string): UpstreamModelMetadata | undefined;
}

/** 当前进程注册的服务实例。 */
let activeService: UpstreamModelInfoLookup | undefined;

/**
 * 注册服务实例；容器初始化时调用。
 * @param service - 服务实例
 */
export function registerUpstreamModelInfoService(service: UpstreamModelInfoLookup): void {
	activeService = service;
}

/** 注销服务实例（测试与进程收尾用）。 */
export function resetUpstreamModelInfoService(): void {
	activeService = undefined;
}

/** 取当前服务实例；未注册时 undefined。 */
export function getUpstreamModelInfoService(): UpstreamModelInfoLookup | undefined {
	return activeService;
}

/**
 * 取某个上游模型当前的归一化元信息（只读内存，不触发等待）。
 * @param source - 来源
 * @param modelId - 上游模型 ID
 */
export function upstreamMetadataFor(source: UpstreamModelRef["source"], modelId: string): UpstreamModelMetadata | undefined {
	return activeService?.metadata(source, modelId);
}

/**
 * 按部署取上游元信息。
 * @param ref - 部署解析出的上游键
 */
export function upstreamMetadataForRef(ref: UpstreamModelRef | undefined): UpstreamModelMetadata | undefined {
	return ref === undefined ? undefined : upstreamMetadataFor(ref.source, ref.upstreamModel);
}

/** 上游价格与抓取时间的快照键（写 spend 日志用）。 */
export interface UpstreamModelSnapshot {
	/** 订阅来源。 */
	readonly source: SubscriptionSource;
	/** 上游模型 ID。 */
	readonly upstreamModel: string;
	/** 抓取时间（ISO 字符串）。 */
	readonly fetchedAt: string;
	/** 归一化元信息。 */
	readonly metadata: UpstreamModelMetadata;
}

/**
 * 按部署取上游缓存快照（含抓取时间）。写费用日志时冻结价格用；
 * 未注册服务或没有命中时返回 undefined。
 * @param ref - 部署解析出的上游键
 */
export function upstreamSnapshotForRef(ref: UpstreamModelRef | undefined): UpstreamModelSnapshot | undefined {
	if (ref === undefined) {
		return undefined;
	}
	const record = activeService?.record(ref.source, ref.upstreamModel);
	if (record === undefined || record.metadata === undefined) {
		return undefined;
	}
	return {
		source: ref.source,
		upstreamModel: ref.upstreamModel,
		fetchedAt: record.fetchedAt.toISOString(),
		metadata: record.metadata,
	};
}
