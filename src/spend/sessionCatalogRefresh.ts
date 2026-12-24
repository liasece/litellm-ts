import type { DrizzleDb } from "../core/db/Database";
import { createModuleLogger } from "../core/utils/logger";
import { refreshSessionCatalog } from "../repositories/SessionRollupRepository";
import { publishSpendLogChange } from "./spendLogChangeFeed";

const logger = createModuleLogger("SessionCatalog");

/**
 * 每次只执行一批；启动和重启均从数据库剩余队列恢复，无请求时退回低频检查。
 * @param db - 日志库
 */
export function startSessionCatalogRefresh(db: DrizzleDb) {
	let stopped = false;
	let current: Promise<void> | undefined;
	let backfill = false;
	let timer: NodeJS.Timeout;
	const schedule = (ms: number) => {
		if (stopped) {
			return;
		}
		timer = setTimeout(() => {
			current = run();
		}, ms);
		timer.unref();
	};
	const run = async () => {
		try {
			const result = await refreshSessionCatalog(db);
			if ((result.live && result.completed > 0) || (!result.more && backfill)) {
				publishSpendLogChange();
			}
			backfill = result.more;
			schedule(result.more ? 20 : 1500);
		} catch (error) {
			const code =
				error instanceof Error && "cause" in error && error.cause instanceof Error && "code" in error.cause
					? String(error.cause.code)
					: "";
			logger.warn("会话列表汇总暂时失败，保留队列稍后重试", { code: /^[A-Z0-9]{5}$/.test(code) ? code : "unknown" });
			schedule(10000);
		}
	};
	schedule(1200);
	return async () => {
		stopped = true;
		clearTimeout(timer);
		await current;
	};
}
