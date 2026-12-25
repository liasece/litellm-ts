import { sampleDatabasePool } from "./DatabaseMetrics";
import { Histogram } from "./Metrics";
import { droppedSeries, metricsRegistry } from "./MetricCatalog";

/** 两个指标入口在输出前使用同一套当前值，避免依赖安装顺序。 */
export function refreshCurrentMetrics(): void {
	sampleDatabasePool();
	let dropped = 0;
	for (const metric of metricsRegistry.metrics) {
		if (metric instanceof Histogram) {
			dropped += metric.dropped;
		}
	}
	droppedSeries.set(dropped);
}
