import type { UsageMetadata } from "../support/UsageModels";

export interface RequestComposition {
	total: number;
	successful: number;
	failed: number;
	/** 已记录但不是 success/failure 终态的请求（含 cancelled/aborted）；只由已有三个聚合数派生。 */
	unclassified: number;
	successRate: number | null;
	unclassifiedShare: number | null;
}

/**
 * 后端 counted total 不按状态过滤，成功/失败只数各自的两个终态；直方图关系因此缺一个派生桶。
 * 这里不改变后端统计口径，也不把 aborted/cancelled 算成 failure，只把可见的差额变成“未归类”。
 */
export function requestComposition(
	metadata: Pick<UsageMetadata, "total_api_requests" | "total_successful_requests" | "total_failed_requests">,
): RequestComposition {
	const total = Math.max(0, metadata.total_api_requests);
	const successful = Math.max(0, metadata.total_successful_requests);
	const failed = Math.max(0, metadata.total_failed_requests);
	const unclassified = Math.max(0, total - successful - failed);
	return {
		total,
		successful,
		failed,
		unclassified,
		successRate: total > 0 ? (successful / total) * 100 : null,
		unclassifiedShare: total > 0 ? (unclassified / total) * 100 : null,
	};
}
