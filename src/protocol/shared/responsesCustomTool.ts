/**
 * Responses custom 工具的纯转换语义。
 *
 * Codex 的 custom 工具接收自由文本（例如 `exec`、`apply_patch`），Chat 只接受 JSON 参数
 * 的 function。两个协议方向都要把 custom 包成一个带 `input` 字段的 function，回来时再从
 * arguments 解包成自由文本。参考项目 Magpie 与 CLIProxyAPI 都选择了这一等价包装，并在
 * 响应方向还原 custom_tool_call，而不是把普通 function_call 直接交给客户端。
 */

import { asRecord, stringAt } from "./access";

/** custom 工具折成 function 时的参数 schema。 */
export const CUSTOM_TOOL_INPUT_SCHEMA: Readonly<Record<string, unknown>> = {
	type: "object",
	properties: {
		input: {
			type: "string",
			description: "The tool's free-form input, the whole of it, exactly as it is to be run.",
		},
	},
	required: ["input"],
	additionalProperties: false,
};

/**
 * 为 custom 工具生成 Chat function 的描述。
 *
 * 原始描述可能没有说明这个包裹，模型会按普通 JSON 工具调用。因此必须补上「整段自由输入
 * 放进 input 字符串」；带 grammar 的 custom 工具还要保留语法，否则模型生成的文本不合语法。
 * @param tool - custom 工具声明
 */
export function customToolDescription(tool: Record<string, unknown>): string {
	const own = stringAt(tool, "description")?.trim() ?? "";
	const parts: string[] = [];
	if (own.length > 0) {
		parts.push(own);
	}
	parts.push(
		"Put the tool's whole free-form input, as it is to be run, in the `input` string; it is passed on as written, so it is not itself JSON.",
	);
	const format = asRecord(tool["format"]);
	const syntax = stringAt(format, "syntax") ?? "the";
	const definition = stringAt(format, "definition")?.trim();
	if (stringAt(format, "type") === "grammar" && definition !== undefined && definition.length > 0) {
		parts.push(`The input follows this ${syntax} grammar:\n${definition}`);
	}
	return parts.join("\n\n");
}

/**
 * 从 Chat function arguments 解包 custom 的自由文本 input。
 *
 * 优先取 `input` 字段；整个参数是字符串或恰有一个字符串值时也接受，兼容上游把参数
 * 放在另一名字的情况；完全无法识别时原样返回 arguments，避免悄悄丢掉用户输入。
 * @param args - Chat `function.arguments` 字符串
 */
export function unwrapCustomToolInput(args: unknown): string {
	if (typeof args !== "string") {
		return "";
	}
	try {
		const parsed: unknown = JSON.parse(args);
		const record = asRecord(parsed);
		if (record === undefined) {
			return typeof parsed === "string" ? parsed : args;
		}
		if (typeof record["input"] === "string") {
			return record["input"];
		}
		const values = Object.values(record);
		if (values.length === 1 && typeof values[0] === "string") {
			return values[0];
		}
		return args;
	} catch {
		return args;
	}
}

/**
 * 把 custom 的自由文本包装成 Chat function arguments。
 * @param input - `custom_tool_call.input`
 */
export function customToolArguments(input: string): string {
	return JSON.stringify({ input: input });
}
