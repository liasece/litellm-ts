/**
 * OpenAI 工具定义 -> Anthropic 工具定义
 *
 * 覆盖工具列表、tool_choice、deferred tool 引用展开、input_schema 过滤、
 * web_search 与 response_format 兜底工具。它们都是「入参进、结构出」的纯映射，
 * 与 Provider 实例状态无关，因此单独成文件。
 */

import { RESPONSE_FORMAT_TOOL_NAME } from "./constants";
import type { AnthropicToolChoice, AnthropicWebSearchTool } from "./types";

/**
 * 把 tool_choice / parallel_tool_calls 映射成 Anthropic tool_choice。
 * @param toolChoice - 字符串或对象形态的 tool_choice
 * @param parallelToolCalls - 是否允许并行工具调用
 */
export function mapToolChoice(
	toolChoice: string | Record<string, unknown> | undefined,
	parallelToolCalls: boolean | undefined,
): AnthropicToolChoice | undefined {
	let tc: AnthropicToolChoice | undefined;

	if (typeof toolChoice === "string") {
		switch (toolChoice) {
			case "auto":
				tc = { type: "auto" };
				break;
			case "required":
				tc = { type: "any" };
				break;
			case "none":
				tc = { type: "none" };
				break;
			default:
				// Python returns None for unknown string tool_choice
				break;
		}
	} else if (typeof toolChoice === "object" && toolChoice !== null) {
		const tcObj = toolChoice as Record<string, unknown>;
		if ("type" in tcObj && !("function" in tcObj)) {
			const type = tcObj.type as string;
			if (type === "auto") {
				tc = { type: "auto" };
			} else if (type === "any" || type === "required") {
				tc = { type: "any" };
			} else if (type === "none") {
				tc = { type: "none" };
			} else if (type === "tool") {
				tc = { type: "tool", name: (tcObj.name as string) ?? "unknown" };
			}
		} else {
			const fnName = (tcObj.function as Record<string, unknown> | undefined)?.name as string | undefined;
			if (fnName) {
				tc = { type: "tool", name: fnName };
			}
		}
	}
	if (parallelToolCalls !== undefined && tc) {
		if (typeof toolChoice === "string" ? toolChoice !== "none" : tc.type !== "none") {
			(tc as Record<string, unknown>)["disable_parallel_tool_use"] = !parallelToolCalls;
		}
	} else if (parallelToolCalls !== undefined && !tc) {
		tc = { type: "auto", disable_parallel_tool_use: !parallelToolCalls };
	}

	return tc;
}

/**
 * PY: Separate deferred tools (defer_loading: true) from non-deferred.
 * Deferred tools are moved to a separate list; tool references point to them.
 * (transformation.py:659-720)
 * @param tools
 */
function separateDeferredTools(tools: unknown[]): { active: unknown[]; deferred: unknown[] } {
	const active: unknown[] = [];
	const deferred: unknown[] = [];
	for (const t of tools) {
		const tool = t as Record<string, unknown>;
		if (tool.defer_loading || (tool.function as Record<string, unknown> | undefined)?.defer_loading) {
			deferred.push(t);
		} else {
			active.push(t);
		}
	}
	return { active: active, deferred: deferred };
}

/**
 * PY: Expand tool references. If a tool has a "tool_reference" field, look up
 * the referenced tool in the deferred list and inline it.
 * @param active
 * @param deferred
 */
function expandToolReferences(active: unknown[], deferred: unknown[]): unknown[] {
	const deferredByName = new Map<string, unknown>();
	for (const d of deferred) {
		const dTool = d as Record<string, unknown>;
		const name = (dTool.name as string) || ((dTool.function as Record<string, unknown> | undefined)?.name as string);
		if (name) {
			deferredByName.set(name, d);
		}
	}
	const expanded: unknown[] = [];
	for (const t of active) {
		const tool = t as Record<string, unknown>;
		const ref = tool.tool_reference as string | undefined;
		if (ref && deferredByName.has(ref)) {
			const refTool = deferredByName.get(ref) as Record<string, unknown>;
			const merged = { ...refTool, ...tool };
			expanded.push(merged);
		} else {
			expanded.push(t);
		}
	}
	return expanded;
}

/**
 * 把 OpenAI 工具定义映射成 Anthropic 工具定义，含 deferred 工具与引用展开。
 * @param tools - OpenAI tools 数组
 * @throws {Error} When a native tool has invalid display params, defer_loading or allowed_callers
 */
export function mapTools(tools: unknown): unknown[] {
	const toolsArr = tools as unknown[];
	// PY: separate deferred tools before mapping (transformation.py:659-720)
	const { active, deferred } = separateDeferredTools(toolsArr);
	// PY: expand tool references (transformation.py:659-720)
	const expanded = expandToolReferences(active, deferred);

	const transformed: unknown[] = [];
	for (const t of expanded) {
		const tool = t as Record<string, unknown>;

		// Pass through native Anthropic tool types
		const nativeTypes = [
			"computer_20250124",
			"computer_20250305",
			"computer_use",
			"text_editor_20250124",
			"text_editor_20250305",
			"text_editor_20250705",
			"text_editor_20250916",
			"text_editor_20250507",
			"mcp_server",
			"tool_search",
			"tool_search_2025",
			"code_execution_20250522",
			"code_execution_20250825",
			"tool_search_tool_regex_20251119",
			"tool_search_tool_bm25_20251119",
			"web_search",
			"web_fetch",
			"memory",
			"bash",
		];
		if (typeof tool.type === "string" && nativeTypes.some((t) => (tool.type as string).startsWith(t))) {
			// PY: computer_ type validation - display params from function.parameters (transformation.py:439-466)
			if (tool.type === "computer_20250124" || tool.type === "computer_20250305" || tool.type === "computer_use") {
				const fnParams = (tool.function as Record<string, unknown> | undefined)?.parameters as Record<string, unknown> | undefined;
				const dw = typeof tool.display_width_px === "number" ? tool.display_width_px : fnParams?.display_width_px;
				const dh = typeof tool.display_height_px === "number" ? tool.display_height_px : fnParams?.display_height_px;
				if (typeof dw !== "number" || typeof dh !== "number") {
					throw new Error(`Computer tool requires display_width_px and display_height_px (got w=${String(dw)}, h=${String(dh)})`);
				}
			}
			const mapped: Record<string, unknown> = { ...tool } as Record<string, unknown>;
			// PY: handle display_number on mapped (transformation.py:462-464)
			const isCompType = tool.type === "computer_20250124" || tool.type === "computer_20250305" || tool.type === "computer_use";
			if (isCompType) {
				const fnParams2 = (tool.function as Record<string, unknown> | undefined)?.parameters as Record<string, unknown> | undefined;
				const dn2 = typeof tool.display_number === "number" ? tool.display_number : fnParams2?.display_number;
				if (dn2 !== undefined) {
					mapped.display_number = dn2;
				}
			}
			// PY: exclude cache_control on tool_search tools (transformation.py:514-531)
			const isToolSearch = typeof tool.type === "string" && tool.type.includes("tool_search");
			if (isToolSearch && mapped.cache_control !== undefined) {
				delete mapped.cache_control;
			}
			// PY: exclude defer_loading only on computer_use, not computer_20250124/20250305 (transformation.py:533-579)
			const isDeferExcluded = tool.type === "computer_20241022" || tool.type === "computer_20250124" || isToolSearch;
			if (tool.defer_loading !== undefined && !isDeferExcluded) {
				if (typeof tool.defer_loading !== "boolean") {
					throw new Error("defer_loading must be a boolean");
				}
				mapped.defer_loading = tool.defer_loading;
			}
			if (tool.allowed_callers !== undefined && !isDeferExcluded) {
				if (!Array.isArray(tool.allowed_callers) || !tool.allowed_callers.every((c) => typeof c === "string")) {
					throw new Error("allowed_callers must be a list of strings");
				}
				mapped.allowed_callers = tool.allowed_callers;
			}
			// PY: input_examples only for custom tools (transformation.py:581-593)
			// Skip for native types
			transformed.push(mapped);
			continue;
		}

		// PY: type="mcp" -> OpenAI MCP server tool mapped to Anthropic URL format (transformation.py:483-486,597-626)
		// DIFF-ANTH-01: 额外支持 (server_label && server_url) 形式的 mcp tool 输入（无 type 字段）
		if (tool.type === "mcp" || (tool.server_label && tool.server_url)) {
			const mapped: Record<string, unknown> = {
				type: "url",
				url: (tool.server_url as string) ?? (tool.url as string) ?? "",
				name: (tool.server_label as string) ?? (tool.name as string) ?? "",
			};
			if (tool.tool_configuration) {
				mapped["tool_configuration"] = tool["tool_configuration"];
			}
			if (tool.headers) {
				const toolHeaders = tool.headers as Record<string, unknown>;
				if (toolHeaders["Authorization"]) {
					mapped["authorization_token"] = (toolHeaders["Authorization"] as string).replace("Bearer ", "");
				}
			}
			transformed.push(mapped);
			continue;
		}

		// PY: type="url" -> MCP Server tool (transformation.py:481-486,597-626)
		if (tool.type === "url") {
			const mapped: Record<string, unknown> = {
				type: "url_2025_08",
				name: (tool.name as string) ?? "",
				url: (tool.url as string) ?? ((tool as Record<string, unknown>).server_url as string),
			};
			if (tool.description) {
				mapped.description = tool.description;
			}
			transformed.push(mapped);
			continue;
		}

		// PY: type="mcp" / mcp_client -> MCP Server tool (transformation.py:597-626)
		if (tool.type === "mcp_client") {
			const mapped: Record<string, unknown> = {
				type: "mcp_client_2025_10",
				name: (tool.name as string) ?? (tool.id as string) ?? "",
				identifier: (tool.identifier as string) ?? (tool.id as string) ?? "",
			};
			if (tool.description) {
				mapped.description = tool.description;
			}
			transformed.push(mapped);
			continue;
		}

		if (tool.input_schema) {
			const mapped = { ...(tool as Record<string, unknown>) } as Record<string, unknown>;
			// PY: filter input_schema to Anthropic-supported fields (transformation.py:419-425)
			// Uses a lighter filter that only strips unsupported constraints without adding additionalProperties
			mapped.input_schema = filterToolInputSchema(mapped.input_schema as Record<string, unknown>);
			// PY: defer_loading, allowed_callers, input_examples passthrough (transformation.py:533-593)
			if (tool.defer_loading !== undefined) {
				mapped.defer_loading = tool.defer_loading;
			}
			if (tool.allowed_callers !== undefined) {
				mapped.allowed_callers = tool.allowed_callers;
			}
			// PY: input_examples only for custom tools (transformation.py:581-593)
			if (tool.input_examples !== undefined) {
				mapped.input_examples = tool.input_examples;
			}
			transformed.push(mapped);
			continue;
		}
		if (tool.type === "function") {
			const fn = tool.function as Record<string, unknown> | undefined;
			if (!fn) {
				transformed.push(tool);
				continue;
			}
			const inputSchema = { ...((fn.parameters as Record<string, unknown>) ?? {}) };
			if (inputSchema.type !== "object") {
				inputSchema.type = "object";
			}
			if (!inputSchema.properties) {
				inputSchema.properties = {};
			}
			const mapped: Record<string, unknown> = { name: fn.name ?? "", input_schema: inputSchema };
			if (fn.description) {
				mapped.description = fn.description as string;
			}
			if ((fn as Record<string, unknown>).cache_control) {
				mapped.cache_control = (fn as Record<string, unknown>).cache_control;
			}
			// PY: defer_loading, allowed_callers, input_examples passthrough (transformation.py:533-593)
			if ((fn as Record<string, unknown>).defer_loading !== undefined) {
				mapped.defer_loading = (fn as Record<string, unknown>).defer_loading;
			}
			if ((fn as Record<string, unknown>).allowed_callers !== undefined) {
				mapped.allowed_callers = (fn as Record<string, unknown>).allowed_callers;
			}
			// PY: input_examples only for custom tools (transformation.py:581-593)
			// Already handled via function -> custom tool mapping
			transformed.push(mapped);
			continue;
		}
		transformed.push(t);
	}
	// Append deferred tools to the end (PY: transformation.py:714-720)
	for (const d of deferred) {
		transformed.push(d);
	}
	return transformed;
}

/**
 * 为 response_format 生成承载 JSON Schema 的 Anthropic 工具。
 * @param responseFormat - OpenAI response_format 对象
 */
export function createJsonToolCall(responseFormat: Record<string, unknown>): Record<string, unknown> {
	const name = (responseFormat.name as string) ?? RESPONSE_FORMAT_TOOL_NAME;
	const schema = (responseFormat.json_schema as Record<string, unknown> | undefined) ?? { type: "object" };
	const inputSchema: Record<string, unknown> = { type: "object" };
	if (schema.schema) {
		const rawSchema = schema.schema as Record<string, unknown>;
		if (rawSchema.properties || rawSchema.type === "object") {
			Object.assign(inputSchema, rawSchema);
		} else {
			inputSchema.properties = rawSchema;
		}
	} else if (schema.properties) {
		Object.assign(inputSchema, schema);
	} else {
		inputSchema.additionalProperties = true;
		inputSchema.properties = {};
	}
	return { name: name, description: "JSON output", input_schema: inputSchema };
}

/**
 * 把 web_search_options 映射成 Anthropic hosted web_search 工具。
 * @param value - web_search_options 对象
 */
export function mapWebSearchTool(value: Record<string, unknown>): AnthropicWebSearchTool {
	const tool: AnthropicWebSearchTool = { type: "web_search_20250305", name: "web_search" };
	const userLocation = value.user_location as Record<string, unknown> | undefined;
	if (userLocation) {
		const approximate = userLocation.approximate as Record<string, unknown> | undefined;
		if (approximate) {
			const anthropicLocation: Record<string, unknown> = { type: "approximate" };
			for (const key of ["country", "city", "region", "timezone"] as const) {
				if (approximate[key] !== undefined) {
					anthropicLocation[key] = approximate[key];
				}
			}
			tool.user_location = anthropicLocation;
		}
	}
	const searchContextSize = value.search_context_size as string | undefined;
	if (searchContextSize) {
		const maxUsesMap: Record<string, number> = { low: 1, medium: 5, high: 10 };
		if (maxUsesMap[searchContextSize] !== undefined) {
			tool.max_uses = maxUsesMap[searchContextSize];
		}
	}
	return tool;
}

// PY: lighter schema filter for tool input_schema — strips unsupported constraint fields
// without adding additionalProperties (transformation.py:419-425)
function filterToolInputSchema(schema: Record<string, unknown>): Record<string, unknown> {
	if (!schema || typeof schema !== "object") {
		return schema;
	}
	const unsupportedToolFields = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength"]);
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema)) {
		if (unsupportedToolFields.has(key)) {
			continue;
		}
		if (key === "properties" && typeof value === "object" && value !== null) {
			const filteredProps: Record<string, unknown> = {};
			for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
				filteredProps[propKey] =
					typeof propVal === "object" && propVal !== null ? filterToolInputSchema(propVal as Record<string, unknown>) : propVal;
			}
			result[key] = filteredProps;
		} else if (key === "items" && typeof value === "object" && value !== null) {
			result[key] = filterToolInputSchema(value as Record<string, unknown>);
		} else if ((key === "anyOf" || key === "allOf" || key === "oneOf") && Array.isArray(value)) {
			result[key] = value.map((item: unknown): unknown => {
				return typeof item === "object" && item !== null ? filterToolInputSchema(item as Record<string, unknown>) : item;
			});
		} else {
			result[key] = value;
		}
	}
	return result;
}
