/**
 * response_format -> Anthropic output_format
 *
 * OpenAI 的 json_schema 与 Anthropic 的 output_format 对 JSON Schema 的
 * 支持范围不同，需要先解析 $defs 再按 Anthropic 接受度裁剪；context_management
 * 的 edits 也在这层做形态转换。它们都是纯结构转换，拆出来让请求组装保持线性。
 */

import type { AnthropicOutputSchema } from "./types";

/**
 * 把 OpenAI response_format 转成 Anthropic 原生 output_format。
 * @param value - OpenAI response_format 对象
 */
export function mapResponseFormatToAnthropicOutputFormat(value: Record<string, unknown>): AnthropicOutputSchema | null {
	if (!value || value.type === "text") {
		return null;
	}
	let jsonSchema: Record<string, unknown> | undefined;
	if (value.response_schema) {
		jsonSchema = value.response_schema as Record<string, unknown>;
	} else if (value.json_schema) {
		const js = value.json_schema as Record<string, unknown>;
		jsonSchema = (js.schema as Record<string, unknown>) ?? js;
	}
	if (!jsonSchema) {
		return null;
	}
	const resolved = resolveDefs(jsonSchema);
	const filtered = filterAnthropicOutputSchema(resolved);
	return { type: "json_schema", schema: filtered };
}

function resolveDefs(schema: Record<string, unknown>): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	const defs: Record<string, unknown> = {};
	if (schema.$defs) {
		Object.assign(defs, schema.$defs as Record<string, unknown>);
	}
	if (schema.definitions) {
		Object.assign(defs, schema.definitions as Record<string, unknown>);
	}

	const resolveRef = (val: unknown): unknown => {
		if (typeof val === "string") {
			for (const [prefix, offset] of [
				["/$defs/", 7],
				["#/$defs/", 8],
				["/definitions/", 13],
				["#/definitions/", 14],
			] as const) {
				if (val.startsWith(prefix)) {
					const key = val.slice(offset);
					return defs[key] ?? val;
				}
			}
		}
		return val;
	};

	const deepResolve = (val: unknown): unknown => {
		if (Array.isArray(val)) {
			return val.map(deepResolve);
		}
		if (val && typeof val === "object") {
			const obj: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
				if (k === "$ref") {
					const resolved = resolveRef(v);
					if (resolved !== v && typeof resolved === "object") {
						Object.assign(obj, deepResolve(resolved) as Record<string, unknown>);
					} else {
						obj[k] = v;
					}
				} else if (k !== "$defs" && k !== "definitions") {
					obj[k] = deepResolve(v);
				}
			}
			return obj;
		}
		return val;
	};

	for (const [k, v] of Object.entries(schema)) {
		if (k === "$defs" || k === "definitions") {
			continue;
		}
		result[k] = deepResolve(v);
	}
	return result;
}

function filterAnthropicOutputSchema(schema: Record<string, unknown>): Record<string, unknown> {
	if (!schema || typeof schema !== "object") {
		return schema;
	}

	const unsupportedFields = new Set([
		"maxItems",
		"minItems",
		"minimum",
		"maximum",
		"exclusiveMin",
		"exclusiveMax",
		"exclusiveMinimum",
		"exclusiveMaximum",
		"minLength",
		"maxLength",
	]);

	const constraintLabels: Record<string, string> = {
		minItems: "minimum number of items: {}",
		maxItems: "maximum number of items: {}",
		minimum: "minimum value: {}",
		maximum: "maximum value: {}",
		exclusiveMin: "exclusive minimum value: {}",
		exclusiveMax: "exclusive maximum value: {}",
		exclusiveMinimum: "exclusive minimum value: {}",
		exclusiveMaximum: "exclusive maximum value: {}",
		minLength: "minimum length: {}",
		maxLength: "maximum length: {}",
	};

	const constraintDescriptions: string[] = [];
	for (const field of unsupportedFields) {
		if (schema[field] !== undefined && constraintLabels[field]) {
			constraintDescriptions.push(constraintLabels[field].replace("{}", String(schema[field])));
		}
	}

	const result: Record<string, unknown> = {};
	if (constraintDescriptions.length > 0) {
		const existingDesc = schema.description as string | undefined;
		const constraintNote = "Note: " + constraintDescriptions.join(", ") + ".";
		result.description = existingDesc ? existingDesc + " " + constraintNote : constraintNote;
	}

	for (const [key, value] of Object.entries(schema)) {
		if (unsupportedFields.has(key)) {
			continue;
		}
		if (key === "description" && result.description !== undefined) {
			continue;
		}

		if (key === "properties" && typeof value === "object" && value !== null) {
			const filteredProps: Record<string, unknown> = {};
			for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
				filteredProps[propKey] =
					typeof propVal === "object" && propVal !== null
						? filterAnthropicOutputSchema(propVal as Record<string, unknown>)
						: propVal;
			}
			result[key] = filteredProps;
		} else if (key === "items" && typeof value === "object" && value !== null) {
			result[key] = filterAnthropicOutputSchema(value as Record<string, unknown>);
		} else if ((key === "$defs" || key === "definitions") && typeof value === "object" && value !== null) {
			const filteredDefs: Record<string, unknown> = {};
			for (const [defKey, defVal] of Object.entries(value as Record<string, unknown>)) {
				filteredDefs[defKey] =
					typeof defVal === "object" && defVal !== null ? filterAnthropicOutputSchema(defVal as Record<string, unknown>) : defVal;
			}
			result[key] = filteredDefs;
		} else if ((key === "anyOf" || key === "allOf" || key === "oneOf") && Array.isArray(value)) {
			result[key] = value.map((item: unknown) => {
				return typeof item === "object" && item !== null ? filterAnthropicOutputSchema(item as Record<string, unknown>) : item;
			});
		} else {
			result[key] = value;
		}
	}

	if (result.type === "object" && !("additionalProperties" in result)) {
		result.additionalProperties = false;
	}

	return result;
}

/**
 * 把 OpenAI 形态的 context_management 转成 Anthropic edits。
 * @param contextManagement - OpenAI context_management 原值
 */
export function mapOpenAIContextManagementToAnthropic(contextManagement: unknown): Record<string, unknown> | null {
	if (typeof contextManagement === "object" && contextManagement !== null) {
		const cm = contextManagement as Record<string, unknown>;
		if (cm.edits && Array.isArray(cm.edits)) {
			return cm;
		}
	}
	if (Array.isArray(contextManagement)) {
		const anthropicEdits: Record<string, unknown>[] = [];
		for (const entry of contextManagement) {
			if (!entry || typeof entry !== "object") {
				continue;
			}
			const e = entry as Record<string, unknown>;
			if (e.type === "compaction") {
				const edit: Record<string, unknown> = { type: "compact_20260112" };
				const compactThreshold = e.compact_threshold;
				if (compactThreshold !== undefined && typeof compactThreshold === "number") {
					edit.trigger = { type: "input_tokens", value: Math.round(compactThreshold) };
				}
				for (const k of Object.keys(e)) {
					if (k !== "type" && k !== "compact_threshold") {
						edit[k] = e[k];
					}
				}
				anthropicEdits.push(edit);
			}
		}
		if (anthropicEdits.length > 0) {
			return { edits: anthropicEdits };
		}
	}
	return null;
}
