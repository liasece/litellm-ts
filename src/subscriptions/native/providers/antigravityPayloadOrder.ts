/**
 * Antigravity 请求体的字段顺序还原。
 *
 * 官方客户端按固定的字段顺序序列化 JSON，而 JS 对象的键序取决于构造过程：协议翻译器、
 * schema 清洗、工具名归一化都会改写键的插入顺序。同一条对话每次发出去的字节形态不同，
 * 本身就是「不是那个客户端」的信号，所以发送前按官方样本的顺序重排一次。
 *
 * 规则与 Go 实现的 `antigravity_payload_order.go` 对齐：
 *
 * - 每个语义位置（信封、request、content、part…）有一张有序键表，表内按位置排，表外的键
 *   排在所有已知键之后，同组按字典序，键完全相同时保持原有相对顺序。
 * - 字典类位置（工具调用参数、schema 的 properties、$defs）只递归子结构，不重排名字，
 *   因为它们的顺序是用户数据，改了会改变语义。
 * - 返回新对象，不修改调用方传入的结构。
 */

/** 一次排序时对象所处的语义位置。 */
type AgentMode =
	| "envelope"
	| "request"
	| "content"
	| "part"
	| "call"
	| "response"
	| "tool"
	| "declaration"
	| "labels"
	| "generation"
	| "thinking"
	| "schema"
	| "dictionary"
	| "schemaProperties"
	| "schemaDefinitions";

/** 一个语义位置的排序规则。 */
interface AgentFieldTable {
	/** 按 wire 顺序排列的键。 */
	readonly order: readonly string[];
	/** 键到子节点语义位置的映射；未列出的键不递归。 */
	readonly children: Readonly<Record<string, AgentMode>>;
}

/**
 * 构造一张表。
 * @param order - 按 wire 顺序排列的键
 * @param children - 键到子模式的映射
 */
function table(order: string, children: Readonly<Record<string, AgentMode>> = {}): AgentFieldTable {
	return { order: order.split(" "), children: children };
}

/** 各语义位置的排序规则。 */
const AGENT_FIELDS: Readonly<Record<Exclude<AgentMode, "dictionary" | "schemaProperties" | "schemaDefinitions">, AgentFieldTable>> = {
	envelope: table("project requestId request model userAgent requestType userPromptId enabledCreditTypes", {
		request: "request",
	}),
	request: table("contents systemInstruction tools labels generationConfig sessionId toolConfig safetySettings continuationToken", {
		contents: "content",
		systemInstruction: "content",
		system_instruction: "content",
		tools: "tool",
		labels: "labels",
		generationConfig: "generation",
		generation_config: "generation",
	}),
	content: table("role parts", { parts: "part" }),
	part: table("text functionCall functionResponse thoughtSignature", {
		functionCall: "call",
		function_call: "call",
		functionResponse: "response",
		function_response: "response",
	}),
	call: table("id name args", { args: "dictionary" }),
	response: table("id name response", { response: "dictionary", parts: "part" }),
	tool: table("functionDeclarations", { functionDeclarations: "declaration", function_declarations: "declaration" }),
	declaration: table("name description parameters", {
		parameters: "schema",
		parametersJsonSchema: "schema",
		parameters_json_schema: "schema",
		response: "schema",
		responseJsonSchema: "schema",
		response_json_schema: "schema",
	}),
	labels: table(
		"cascade_id last_execution_id last_step_index model_enum parent_cascade_id prompt_cache_keep_alive request_id root_cascade_id siloed subagent_type trajectory_id trajectory_source used_claude used_claude_conservative used_non_gemini_model",
	),
	generation: table("maxOutputTokens thinkingConfig", {
		thinkingConfig: "thinking",
		thinking_config: "thinking",
		responseSchema: "schema",
		response_schema: "schema",
		responseJsonSchema: "schema",
		response_json_schema: "schema",
	}),
	thinking: table("includeThoughts thinkingLevel thinkingBudget"),
	schema: table("type description properties required items enum minLength minimum minItems", {
		items: "schema",
		additionalProperties: "schema",
		additionalItems: "schema",
		propertyNames: "schema",
		contains: "schema",
		prefixItems: "schema",
		anyOf: "schema",
		oneOf: "schema",
		allOf: "schema",
		not: "schema",
		if: "schema",
		then: "schema",
		else: "schema",
		unevaluatedItems: "schema",
		unevaluatedProperties: "schema",
		properties: "schemaProperties",
		$defs: "schemaDefinitions",
		definitions: "schemaDefinitions",
		patternProperties: "schemaDefinitions",
		dependentSchemas: "schemaDefinitions",
		dependencies: "schemaDefinitions",
	}),
};

/**
 * 判断值是否为普通对象。
 * @param value - 任意值
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 递归排序一个值。
 * @param value - 待排序的值
 * @param mode - 该值所在的语义位置；undefined 表示不排序也不递归
 * @returns 排序后的新值
 */
function orderValue(value: unknown, mode: AgentMode | undefined): unknown {
	if (mode === undefined) {
		return value;
	}
	if (Array.isArray(value)) {
		// 数组元素共用同一个语义位置：contents 里每一项都是 content。
		return value.map((item) => orderValue(item, mode));
	}
	if (!isPlainObject(value)) {
		return value;
	}
	switch (mode) {
		case "dictionary":
			// 工具参数由调用方提供，键序就是数据本身，不能动。
			return value;
		case "schemaProperties":
			return orderMembers(value, undefined, "schema");
		case "schemaDefinitions":
			return orderMembers(value, undefined, "schema");
		default:
			return orderMembers(value, AGENT_FIELDS[mode], undefined);
	}
}

/**
 * 重排一个对象的成员。
 * @param value - 源对象
 * @param fields - 排序表；缺省表示只递归不排序
 * @param uniformChild - 所有成员共用的子模式；与 fields.children 二选一
 * @returns 重排后的新对象；无变化时返回原对象
 */
function orderMembers(
	value: Record<string, unknown>,
	fields: AgentFieldTable | undefined,
	uniformChild: AgentMode | undefined,
): Record<string, unknown> {
	const entries = Object.entries(value);
	if (fields === undefined) {
		let changed = false;
		const recursed = entries.map(([key, item]) => {
			const next = orderValue(item, uniformChild);
			changed = changed || next !== item;
			return [key, next] as const;
		});
		return changed ? buildObject(recursed) : value;
	}
	const unknownRank = fields.order.length + 1;
	const ranked = entries.map(([key, item], index) => {
		const rank = fields.order.indexOf(key);
		return {
			key: key,
			value: item,
			rank: rank < 0 ? unknownRank : rank,
			index: index,
			child: fields.children[key],
		};
	});
	ranked.sort((left, right) => {
		if (left.rank !== right.rank) {
			return left.rank - right.rank;
		}
		if (left.key !== right.key) {
			return left.key < right.key ? -1 : 1;
		}
		return left.index - right.index;
	});
	const reordered = ranked.some((item, index) => item.index !== index);
	let changed = reordered;
	const nextEntries = ranked.map((item) => {
		const next = orderValue(item.value, item.child);
		changed = changed || next !== item.value;
		return [item.key, next] as const;
	});
	return changed ? buildObject(nextEntries) : value;
}

/**
 * 用给定的键序列构造对象。
 *
 * 必须用 `Object.create(null)` 建壳：schema 的 properties 里可能出现 `__proto__` 之类的键，
 * 普通对象字面量赋值会写到原型上而不是自有属性。
 * @param entries - 已排好序的键值对
 */
function buildObject(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
	const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const [key, item] of entries) {
		result[key] = item;
	}
	return result;
}

/**
 * 按官方客户端的字段顺序重排 Antigravity 请求体。
 * @param envelope - 完整的 `v1internal` 信封
 * @returns 重排后的信封
 */
export function orderAntigravityEnvelope(envelope: Record<string, unknown>): Record<string, unknown> {
	const ordered = orderValue(envelope, "envelope");
	return isPlainObject(ordered) ? ordered : envelope;
}
