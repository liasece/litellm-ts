/**
 * 请求级数据库运行时配置。
 *
 * 每个需要 Router 的 HTTP 请求都绑定一份运行时快照（AsyncLocalStorage）。
 * 三张热表（配置、模型部署、凭据）各自由拥有该表的 repository 维护进程内副本：
 * 仓库写入成功后同步或失效副本，因此 WebUI 的配置修改对下一个请求立即生效；
 * 快照本身仍按请求重建，保证请求之间互不共享可变状态。
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ApiError } from "../api/ApiError";
import type { DrizzleDb } from "../db/Database";
import { createModuleLogger } from "../utils/logger";
import type { ServiceConfig } from "./index";
import { CredentialRuntimeAccessor } from "../../credentials/CredentialRuntimeAccessor";
import { proxyModelRowToDeployment } from "../../router/ProxyModelDeployment";
import type { Router, RouterRuntimeSnapshot } from "../../router/Router";
import { RoutingStrategyName } from "../../types/router";
import { configRepositoryFor, type ConfigRow } from "../../repositories/ConfigRepository";
import { modelRepositoryFor, type ModelRow } from "../../repositories/ModelRepository";
import { credentialRepositoryFor, type CredentialRow } from "../../repositories/CredentialRepository";
import { setDbTraceOptions } from "../../observability/DbTrace";

const logger = createModuleLogger("DatabaseRuntimeConfig");

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildYamlRouterSettings(config: ServiceConfig): Record<string, unknown> {
	const raw = config.routerSettingsRaw ?? {};
	const settings: Record<string, unknown> = {
		routing_strategy: config.routerSettings.routing_strategy ?? RoutingStrategyName.LatencyBasedRouting,
		num_retries: config.routerSettings.num_retries ?? 2,
		enable_pre_call_checks: config.routerSettings.enable_pre_call_checks ?? false,
	};
	for (const [key, value] of Object.entries(raw)) {
		if (value !== undefined) {
			settings[key] = structuredClone(value);
		}
	}
	for (const [key, value] of Object.entries({
		allowed_fails: config.routerSettings.allowed_fails,
		cooldown_time: config.routerSettings.cooldown_time,
		request_timeout: config.routerSettings.request_timeout,
	})) {
		if (value !== undefined) {
			settings[key] = value;
		}
	}
	return settings;
}

/**
 * 应用按请求记录 SQL 的调试开关。
 *
 * 开关放在 `general_settings.db_trace`，因为这个表已经由 runtime config 快照按请求读取并按
 * revision 失效，读取它不产生额外查询，改配置对下一个请求立即生效，不需要重启容器或改部署脚本。
 * 支持两种写法：`true` 表示按默认限额开启，对象形式可以带 `requests`（本次最多记录几条请求）、
 * `statements`（单条请求最多留几条语句）与 `session`（换一个值就重置配额，用来再抓一批）。
 * 写成 `false`、缺省或格式不认识一律视为关闭，
 * 因为这是排障开关，默认必须是关的。
 * @param generalSettings - `general_settings` 行
 */
function applyDbTraceSetting(generalSettings: unknown): void {
	if (!isRecord(generalSettings)) {
		setDbTraceOptions({ enabled: false });
		return;
	}
	const raw = generalSettings["db_trace"];
	if (raw === true) {
		setDbTraceOptions({ enabled: true });
		return;
	}
	if (isRecord(raw)) {
		setDbTraceOptions({
			enabled: raw["enabled"] === true,
			maxRequests: typeof raw["requests"] === "number" ? raw["requests"] : undefined,
			maxStatements: typeof raw["statements"] === "number" ? raw["statements"] : undefined,
			session: typeof raw["session"] === "string" ? raw["session"] : undefined,
		});
		return;
	}
	setDbTraceOptions({ enabled: false });
}

/** 数据库是唯一动态真源的请求级 Router 配置加载器。 */
export class DatabaseRuntimeConfigService {
	private readonly _yamlRouterSettings: Record<string, unknown>;

	constructor(
		private readonly _db: DrizzleDb,
		config: ServiceConfig,
	) {
		this._yamlRouterSettings = buildYamlRouterSettings(config);
	}

	/**
	 * 读取一次完整运行时配置并构造请求级快照。
	 * 三张表来自各自的 repository 副本：命中时不产生数据库查询，失效后各装载一次。
	 * @param router - 接收最新部署快照的 Router
	 */
	async loadSnapshot(router: Router): Promise<RouterRuntimeSnapshot> {
		const configRepository = configRepositoryFor(this._db);
		const [configRows, modelRows, credentialRows] = await Promise.all([
			configRepository.snapshotRows(),
			modelRepositoryFor(this._db).snapshotRows(),
			credentialRepositoryFor(this._db).snapshotRows(),
		]);
		return this._buildSnapshot(router, configRows, modelRows, credentialRows, configRepository.revision());
	}

	private _buildSnapshot(
		router: Router,
		configRows: ConfigRow[],
		modelRows: ModelRow[],
		credentialRows: CredentialRow[],
		revision: number,
	): RouterRuntimeSnapshot {
		const configByName = new Map(configRows.map((row) => [row.param_name, row.param_value]));
		const dbGeneralSettings = configByName.get("general_settings");
		const dbRouterSettings = configByName.get("router_settings");
		applyDbTraceSetting(dbGeneralSettings);
		const effectiveSettings: Record<string, unknown> = structuredClone(this._yamlRouterSettings);

		if (isRecord(dbGeneralSettings) && isRecord(dbGeneralSettings["model_group_alias"])) {
			effectiveSettings["model_group_alias"] = structuredClone(dbGeneralSettings["model_group_alias"]);
		}
		if (isRecord(dbRouterSettings)) {
			for (const [key, value] of Object.entries(dbRouterSettings)) {
				effectiveSettings[key] = structuredClone(value);
			}
		}

		const credentials = new CredentialRuntimeAccessor();
		credentials.replaceAll(
			credentialRows.map((row) => ({
				credential_name: row.credential_name,
				credential_values: isRecord(row.credential_values) ? structuredClone(row.credential_values) : {},
				credential_info: isRecord(row.credential_info) ? structuredClone(row.credential_info) : {},
			})),
		);

		const deployments = modelRows.map(proxyModelRowToDeployment);
		return router.createRuntimeSnapshot(deployments, effectiveSettings, credentials, revision);
	}

	/**
	 * 在请求级运行时快照中执行回调；供 WebSocket 等非 Express 链路复用同一套部署与凭据。
	 * @param router - Router
	 * @param callback - 在快照 ALS 上下文中执行
	 */
	async runWithSnapshot<T>(router: Router, callback: () => Promise<T> | T): Promise<T> {
		const existing = router.currentRuntimeSnapshot();
		const snapshot =
			existing !== undefined && existing.configRevision === configRepositoryFor(this._db).revision()
				? existing
				: await this.loadSnapshot(router);
		return await router.runWithRuntimeSnapshot(snapshot, callback);
	}

	/**
	 * Express 中间件：装载失败时 fail closed，绝不回退到旧内存配置。
	 * 同一请求经过多条带该中间件的路由链时复用已绑定的快照，避免重复重建。
	 * @param router
	 */
	middleware(router: Router): RequestHandler {
		return async (_req: Request, _res: Response, next: NextFunction): Promise<void> => {
			try {
				const existing = router.currentRuntimeSnapshot();
				if (existing !== undefined && existing.configRevision === configRepositoryFor(this._db).revision()) {
					next();
					return;
				}
				const snapshot = await this.loadSnapshot(router);
				router.runWithRuntimeSnapshot(snapshot, next);
			} catch (error) {
				logger.error("请求级数据库运行时配置加载失败", {
					error: error instanceof Error ? error.message : String(error),
				});
				next(ApiError.unavailable("Runtime configuration database query failed"));
			}
		};
	}
}
