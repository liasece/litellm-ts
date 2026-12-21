#!/usr/bin/env node
/**
 * 免费模型盘点的只读事实快照。
 *
 * 在 litellm-prod 容器内以 `node -` 运行（cwd /app），从 DATABASE_URL 读连接串，
 * 输出单个 JSON；不打印连接串、凭据或请求内容。判读规则见同目录上级的
 * references/inventory.md，这里只负责把事实取齐。
 */
const { Client } = require("pg");

/** 目录条目的免费线索：ID 带 free 标记，或上游明确给出 0 价。 */
function isFreeHint(modelId, metadata) {
	const marked = /(^|[/:_-])free($|[/:_-])/i.test(modelId);
	const zeroPriced = metadata.inputCostPerToken === 0 && metadata.outputCostPerToken === 0;
	return marked || zeroPriced;
}

async function main() {
	const client = new Client({ connectionString: process.env.DATABASE_URL });
	await client.connect();
	try {
		const models = await client.query(
			'SELECT model_id, model_name, litellm_params, model_info, updated_at FROM "LiteLLM_ProxyModelTable" ORDER BY model_name, model_id',
		);
		const configs = await client.query(
			'SELECT param_name, param_value FROM "LiteLLM_Config" WHERE param_name IN (\'router_settings\', \'general_settings\')',
		);
		const upstream = await client.query(
			'SELECT source, model_id, status, display_name, metadata, error, fetched_at, expires_at FROM "LiteLLM_UpstreamModelMeta" ORDER BY source, model_id',
		);

		const byParam = Object.fromEntries(configs.rows.map((row) => [row.param_name, row.param_value]));
		const router = byParam.router_settings || {};

		const catalogs = {};
		for (const row of upstream.rows) {
			const bucket = (catalogs[row.source] ||= {
				fetched_at: null,
				expires_at: null,
				source_status: null,
				source_error: null,
				models: [],
			});
			if (row.fetched_at && (!bucket.fetched_at || row.fetched_at > bucket.fetched_at)) {
				bucket.fetched_at = row.fetched_at;
			}
			if (row.expires_at && (!bucket.expires_at || row.expires_at > bucket.expires_at)) {
				bucket.expires_at = row.expires_at;
			}
			if (row.model_id === "*") {
				bucket.source_status = row.status;
				bucket.source_error = row.error;
				continue;
			}
			const meta = row.metadata || {};
			bucket.models.push({
				id: row.model_id,
				status: row.status,
				display_name: row.display_name,
				error: row.error,
				context_window: meta.contextWindow ?? null,
				max_output_tokens: meta.maxOutputTokens ?? null,
				input_cost_per_token: meta.inputCostPerToken ?? null,
				output_cost_per_token: meta.outputCostPerToken ?? null,
				cache_read_cost_per_token: meta.cacheReadCostPerToken ?? null,
				cache_write_cost_per_token: meta.cacheWriteCostPerToken ?? null,
				supports_tools: meta.supportsTools ?? null,
				supports_reasoning: meta.supportsReasoning ?? null,
				supports_vision: meta.supportsVision ?? null,
				input_modalities: meta.inputModalities ?? null,
				family: meta.family ?? null,
				canonical_id: meta.canonicalId ?? null,
				release_date: meta.releaseDate ?? null,
				protocol: meta.protocol ?? null,
				free_hint: isFreeHint(row.model_id, meta),
			});
		}

		const deployments = models.rows.map((row) => {
			const params = row.litellm_params || {};
			const info = row.model_info || {};
			const price = (key) => params[key] ?? info[key] ?? null;
			return {
				model_id: row.model_id,
				model_name: row.model_name,
				provider: params.custom_llm_provider ?? null,
				upstream_model: params.model ?? null,
				api_base: params.api_base ?? null,
				credential_name: params.litellm_credential_name ?? null,
				input_cost_per_token: price("input_cost_per_token"),
				output_cost_per_token: price("output_cost_per_token"),
				context_window: info.max_input_tokens ?? null,
				max_output_tokens: info.max_output_tokens ?? null,
				model_info_id: info.id ?? null,
				model_info_key: info.key ?? null,
				model_info_provider: info.litellm_provider ?? null,
				override_model_name: info.override_model_name ?? null,
				fallbacks: info.fallbacks ?? null,
				updated_at: row.updated_at,
			};
		});

		const groups = new Set(deployments.map((deployment) => deployment.model_name));
		const aliasByName = new Map();
		for (const [key, value] of Object.entries(router.model_group_alias ?? {})) {
			aliasByName.set(key, key);
			const names = value && typeof value === "object" ? value.names : null;
			if (Array.isArray(names)) {
				for (const name of names) aliasByName.set(name, key);
			}
		}
		const liveNames = new Set([...groups, ...aliasByName.keys()]);
		const aliasTargets = (value) => {
			if (typeof value === "string") return [value];
			if (value && typeof value === "object" && Array.isArray(value.targets)) return value.targets;
			return [];
		};
		const resolveName = (name) => {
			if (groups.has(name)) return "deployment";
			if (aliasByName.has(name)) return "alias";
			return "dangling";
		};

		const freeDeployments = [];
		const expiredDeployments = [];
		const unpricedDeployments = [];
		const planProviders = new Set(["codex-subscription", "claude", "kimi-subscription", "antigravity", "xai"]);
		for (const deployment of deployments) {
			const catalog = catalogs[deployment.provider] ?? null;
			const entry = catalog?.models.find((model) => model.id === deployment.upstream_model) ?? null;
			const okEntry = entry?.status === "ok" ? entry : null;
			let freeReason = null;
			if (okEntry?.free_hint) {
				freeReason = okEntry.input_cost_per_token === 0 && okEntry.output_cost_per_token === 0
					? "catalog-zero-price"
					: "id-free-marker";
			} else if (
				deployment.provider === null &&
				deployment.input_cost_per_token === 0 &&
				deployment.output_cost_per_token === 0
			) {
				freeReason = "local-zero-price";
			}
			if (freeReason !== null) {
				freeDeployments.push({
					model_id: deployment.model_id,
					model_name: deployment.model_name,
					provider: deployment.provider,
					upstream_model: deployment.upstream_model,
					reason: freeReason,
				});
			}
			const freeMarker = /(^|[/:_-])free($|[/:_-])/i.test(
				`${deployment.model_name} ${deployment.upstream_model ?? ""}`,
			);
			const positivePrice =
				(deployment.input_cost_per_token ?? 0) > 0 ||
				(deployment.output_cost_per_token ?? 0) > 0 ||
				(okEntry?.input_cost_per_token ?? 0) > 0 ||
				(okEntry?.output_cost_per_token ?? 0) > 0;
			if (
				freeReason === null &&
				!freeMarker &&
				!planProviders.has(deployment.provider) &&
				deployment.provider !== null &&
				!positivePrice
			) {
				unpricedDeployments.push({
					model_id: deployment.model_id,
					model_name: deployment.model_name,
					provider: deployment.provider,
					upstream_model: deployment.upstream_model,
					api_base: deployment.api_base,
					reason: "no-price-evidence",
				});
			}
			// 只有免费部署才进入「过期免费模型」候选；已经按量付费的模型调价与本次整理无关。
			if (freeReason === null && !freeMarker) continue;
			if (catalog === null) continue;
			const catalogFresh = catalog.source_status === "ok" && catalog.models.length > 0;
			const updatedAt = deployment.updated_at ? new Date(deployment.updated_at).toISOString() : null;
			const fetchedAt = catalog.fetched_at ? new Date(catalog.fetched_at).toISOString() : null;
			if (entry === null && catalogFresh && fetchedAt !== null && (updatedAt === null || updatedAt < fetchedAt)) {
				expiredDeployments.push({
					model_id: deployment.model_id,
					model_name: deployment.model_name,
					provider: deployment.provider,
					upstream_model: deployment.upstream_model,
					catalog_fetched_at: fetchedAt,
					reason: "upstream-id-absent",
				});
			} else if (okEntry !== null && (okEntry.input_cost_per_token > 0 || okEntry.output_cost_per_token > 0)) {
				expiredDeployments.push({
					model_id: deployment.model_id,
					model_name: deployment.model_name,
					provider: deployment.provider,
					upstream_model: deployment.upstream_model,
					catalog_fetched_at: fetchedAt,
					reason: "upstream-now-paid",
				});
			}
		}

		const deployedPairs = new Set(deployments.map((d) => `${d.provider ?? ""}\u0000${d.upstream_model ?? ""}`));
		const catalogFreeNotDeployed = [];
		for (const [source, catalog] of Object.entries(catalogs)) {
			for (const model of catalog.models) {
				if (model.status !== "ok" || !model.free_hint) continue;
				if (deployedPairs.has(`${source}\u0000${model.id}`)) continue;
				catalogFreeNotDeployed.push({
					provider: source,
					upstream_model: model.id,
					display_name: model.display_name,
					context_window: model.context_window,
					max_output_tokens: model.max_output_tokens,
					supports_tools: model.supports_tools,
					supports_reasoning: model.supports_reasoning,
					supports_vision: model.supports_vision,
					reason: model.input_cost_per_token === 0 && model.output_cost_per_token === 0
						? "catalog-zero-price"
						: "id-free-marker",
				});
			}
		}

		const freeAlias = router.model_group_alias?.free;
		const freeReachable = new Set();
		for (const target of aliasTargets(freeAlias)) {
			freeReachable.add(target);
			const aliasKey = aliasByName.get(target);
			if (aliasKey !== undefined) {
				for (const nested of aliasTargets(router.model_group_alias[aliasKey])) freeReachable.add(nested);
			}
		}
		const freeNotInAlias = freeDeployments
			.filter((deployment) => !freeReachable.has(deployment.model_name))
			.map((deployment) => deployment.model_name);

		const danglingAliasTargets = [];
		for (const [key, value] of Object.entries(router.model_group_alias ?? {})) {
			for (const target of aliasTargets(value)) {
				if (!liveNames.has(target)) {
					danglingAliasTargets.push({ alias: key, target, resolution: resolveName(target) });
				}
			}
		}

		return {
			generated_at: new Date().toISOString(),
			deployments,
			alias_map: router.model_group_alias ?? {},
			fallbacks: router.fallbacks ?? [],
			general_settings: byParam.general_settings ?? {},
			catalogs,
			candidates: {
				free_deployments: freeDeployments,
				expired_deployments: expiredDeployments,
				unpriced_deployments: unpricedDeployments,
				catalog_free_not_deployed: catalogFreeNotDeployed,
				free_not_in_free_alias: freeNotInAlias,
				dangling_alias_targets: danglingAliasTargets,
			},
		};
	} finally {
		await client.end();
	}
}

main()
	.then((payload) => {
		process.stdout.write(JSON.stringify(payload));
	})
	.catch((error) => {
		process.stderr.write(`inventory failed: ${error.message}\n`);
		process.exit(1);
	});
