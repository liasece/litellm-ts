/**
 *
 */
export interface SpendMetadataFields {
	/**
	 *
	 */
	include?: string[];
	/**
	 *
	 */
	exclude?: string[];
}

/**
 * @param value
 * @throws {Error} Rejects invalid input or a denied operation.
 */
export function validateSpendMetadataFields(value: unknown): SpendMetadataFields | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error("spend_logs_metadata_fields must be an object");
	}
	const fields = value as Record<string, unknown>;
	if (Object.keys(fields).some((key) => key !== "include" && key !== "exclude") || ("include" in fields && "exclude" in fields)) {
		throw new Error("spend_logs_metadata_fields requires either include or exclude");
	}
	for (const key of ["include", "exclude"] as const) {
		const list = fields[key];
		if (list !== undefined && (!Array.isArray(list) || list.some((item) => typeof item !== "string" || item.length === 0))) {
			throw new Error(`spend_logs_metadata_fields.${key} must be a string array`);
		}
	}
	return fields as SpendMetadataFields;
}

/**
 * 在 SQL 回收和常规结算中共享强制保留字段，避免同一请求因结束方式不同而改变投影。
 * @param fields - 已验证的字段配置
 */
export function effectiveSpendMetadataFields(fields?: SpendMetadataFields): SpendMetadataFields {
	if (!fields) {
		return {};
	}
	// 能力标记与 status 同等地位：include/exclude 只裁剪可配置的明细，不能把「这条请求
	// 被哪些路由能力处理过」裁掉，否则列表的 Feature 列会随配置静默变空。
	// upstream_errors 同样是诊断事实而非可配置明细，被裁掉后日志详情就无法在最终错误
	// 下方列出全部上游错误。
	const keep = new Set([
		"status",
		"cold_storage_object_key",
		"applied_features",
		"upstream_errors",
		"fallback_timing",
		"internal_call_type",
		"parent_request_id",
	]);
	if (fields.include) {
		return { include: [...new Set([...fields.include, ...keep])] };
	}
	return { exclude: fields.exclude?.filter((key) => !keep.has(key)) };
}

/**
 * Projection is only applied to the persisted metadata column, after billing has been computed.
 * @param metadata
 * @param fields
 */
export function projectSpendMetadata(metadata: Record<string, unknown>, fields?: SpendMetadataFields): Record<string, unknown> {
	if (!fields) {
		return { ...metadata };
	}
	const projected = effectiveSpendMetadataFields(fields);
	const include = projected.include && new Set(projected.include);
	const exclude = new Set(projected.exclude);
	return Object.fromEntries(Object.entries(metadata).filter(([key]) => (include ? include.has(key) : !exclude.has(key))));
}
