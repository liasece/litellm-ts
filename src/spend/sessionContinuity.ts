import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

/** 只标记客户端协议能证明的变换。它们不能代替会话归属与相邻请求的校验。 */
export interface SessionMessageDescription {
	/** 当前请求是否为旁路任务。 */
	readonly kind: "main" | "summary" | "suggestion";
	/** 摘要身份只用于与已保存的响应对照，不保存正文。 */
	readonly checkpoint?: string;
	/** 下游消息数组中的下标，不包含另行传入的 system 或 instructions。 */
	readonly checkpointIndex?: number;
	/** 摘要的协议来源。 */
	readonly checkpointKind?: "dsh" | "codex";
	/** 只是候选，确切关系由 isPrunedToolContinuation 校验。 */
	readonly hasPrunedToolResult: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 客户端标记只控制是否解释 Harness 的专用消息格式，不参与授权。
 * @param proxy - 保存的下游请求
 */
export function isDshClient(proxy: unknown): boolean {
	if (!record(proxy) || !record(proxy.headers)) {
		return false;
	}
	const agent = proxy.headers["user-agent"] ?? proxy.headers["User-Agent"];
	return typeof agent === "string" && /\bdeepseek[- ]harness\b/i.test(agent);
}

/**
 * 摘要两侧的换行随客户端的块拼接方式变化，内文和段落边界仍参与比较。
 * @param text - 摘要正文
 */
export function sessionCheckpointId(text: string): string {
	return createHash("sha256").update(text.trim().replaceAll("\r\n", "\n")).digest("base64url");
}

function textOf(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	let text = "";
	for (const block of content) {
		if (
			record(block) &&
			(block.type === "text" || block.type === "input_text" || block.type === "output_text") &&
			typeof block.text === "string"
		) {
			text += block.text;
		}
	}
	return text;
}

function codexCheckpoint(item: unknown): string | undefined {
	if (!record(item) || item.type !== "compaction" || typeof item.encrypted_content !== "string" || !item.encrypted_content.trim()) {
		return undefined;
	}
	return sessionCheckpointId(item.encrypted_content);
}

/**
 * 压缩结果可同时回显旧消息、旧检查点和本轮回答。只匹配最后一个有载荷的压缩项，
 * 不能把可见回答或普通加密推理当作续接证据。
 * @param response - 原生 Responses 输出或终帧中的 response
 */
export function codexOutputCheckpoint(response: unknown): string | undefined {
	if (!record(response)) {
		return undefined;
	}
	const output = response.output ?? (record(response.response) ? response.response.output : undefined);
	if (!Array.isArray(output)) {
		return undefined;
	}
	return latestCompaction(output)?.checkpoint;
}

function latestCompaction(items: readonly unknown[]) {
	for (let i = items.length - 1; i >= 0; i--) {
		const checkpoint = codexCheckpoint(items[i]);
		if (checkpoint) {
			return { checkpoint: checkpoint, checkpointIndex: i, checkpointKind: "codex" as const };
		}
	}
	return undefined;
}

/**
 * 仅提取最终可见文本。reasoning 与工具输出即使包含摘要标记也不应成为下一轮的归并依据。
 * @param response - 已还原内容块的下游响应
 */
export function summaryResponseId(response: unknown): string | undefined {
	if (!record(response)) {
		return undefined;
	}
	const compact = codexOutputCheckpoint(response);
	if (compact) {
		return compact;
	}
	let text = "";
	if (Array.isArray(response.choices)) {
		const choice: unknown = response.choices[0];
		if (record(choice) && record(choice.message)) {
			text = textOf(choice.message.content);
		}
	} else if (Array.isArray(response.output)) {
		for (let i = response.output.length - 1; i >= 0; i--) {
			const item: unknown = response.output[i];
			if (record(item) && item.role === "assistant") {
				text = textOf(item.content);
				return text.trim() ? sessionCheckpointId(text) : undefined;
			}
		}
	} else {
		text = textOf(response.content);
	}
	if (!text.trim() && typeof response.output_text === "string") {
		text = response.output_text;
	}
	return text.trim() ? sessionCheckpointId(text) : undefined;
}

const PRUNE_MARKER = "\n\n[... tool result middle pruned ...]\n\n";
const SUMMARY_OPEN = "<compacted-summary>";
const SUMMARY_CLOSE = "</compacted-summary>";

function dshCheckpoint(text: string): string | undefined {
	if (
		!text.startsWith("This is an automatically generated checkpoint condensing an earlier span of the conversation") ||
		!text.endsWith(SUMMARY_CLOSE)
	) {
		return undefined;
	}
	const start = text.indexOf(SUMMARY_OPEN);
	if (start < 0 || start > 512) {
		return undefined;
	}
	const summary = text.slice(start + SUMMARY_OPEN.length, -SUMMARY_CLOSE.length);
	return summary.trim() ? sessionCheckpointId(summary) : undefined;
}

function dshRequestKind(last: unknown): SessionMessageDescription["kind"] {
	if (!record(last) || last.role !== "user") {
		return "main";
	}
	const instruction = textOf(last.content).trim();
	if (
		instruction.startsWith("You are performing a CONTEXT CHECKPOINT COMPACTION.") &&
		instruction.includes("Output only the checkpoint text: do not call any tool.")
	) {
		return "summary";
	}
	if (
		/^请根据上面的对话，给出最多 [1-5] 条我接下来最可能发送的消息候选，/.test(instruction) &&
		instruction.endsWith('只输出 JSON：{"suggestions":["候选一","候选二"]}')
	) {
		return "suggestion";
	}
	return "main";
}

function toolText(value: unknown): string | undefined {
	if (!record(value)) {
		return undefined;
	}
	if (
		(value.role === "tool" && typeof value.tool_call_id === "string" && value.tool_call_id) ||
		(value.type === "tool_result" && typeof value.tool_use_id === "string" && value.tool_use_id)
	) {
		return textOf(value.content);
	}
	if (
		(value.type === "function_call_output" || value.type === "custom_tool_call_output") &&
		typeof value.call_id === "string" &&
		value.call_id
	) {
		return textOf(value.output);
	}
	return undefined;
}

/**
 * 仅检查工具结果位置，用户正文中的相同标记不算剪裁。
 * @param message - 候选消息
 */
export function isDshPrunedToolMessage(message: unknown): boolean {
	if (!record(message)) {
		return false;
	}
	if (message.role === "user" && Array.isArray(message.content)) {
		return message.content.some(
			(part: unknown) => record(part) && part.type === "tool_result" && toolText(part)?.includes(PRUNE_MARKER),
		);
	}
	return toolText(message)?.includes(PRUNE_MARKER) ?? false;
}

// 工具输出的非文本部分必须完整保留，例如图片、工具标识和失败状态。
function toolEnvelope(value: Record<string, unknown>) {
	const result = { ...value };
	const key = value.type === "function_call_output" || value.type === "custom_tool_call_output" ? "output" : "content";
	const content = result[key];
	delete result.cache_control;
	delete result[key];
	if (Array.isArray(content)) {
		const other = content.filter(
			(part: unknown) =>
				!record(part) ||
				(part.type !== "text" && part.type !== "input_text" && part.type !== "output_text") ||
				Object.keys(part).some((key) => key !== "type" && key !== "text" && key !== "cache_control"),
		);
		if (other.length) {
			result[key] = other;
		}
	}
	return result;
}

function prunedResult(previous: unknown, current: unknown): boolean {
	if (!record(previous) || !record(current)) {
		return false;
	}
	const shorter = toolText(current);
	const longer = toolText(previous);
	if (!shorter || !longer || shorter.length >= longer.length) {
		return false;
	}
	const marker = shorter.indexOf(PRUNE_MARKER);
	const end = marker + PRUNE_MARKER.length;
	return (
		marker > 0 &&
		end < shorter.length &&
		shorter.lastIndexOf(PRUNE_MARKER) === marker &&
		longer.startsWith(shorter.slice(0, marker)) &&
		longer.endsWith(shorter.slice(end)) &&
		isDeepStrictEqual(toolEnvelope(previous), toolEnvelope(current))
	);
}

/**
 * 在相同位置验证确定性的中段剪裁。只允许从完整结果到较短结果，且可见首尾均须匹配。
 * @param previous - 先前保存的工具消息
 * @param current - 后续请求中的对应消息
 */
export function isPrunedToolContinuation(previous: unknown, current: unknown): boolean {
	if (!record(previous) || !record(current)) {
		return false;
	}
	if (current.role !== "user") {
		return prunedResult(previous, current);
	}
	const before = previous.content;
	const after = current.content;
	if (
		!Array.isArray(before) ||
		!Array.isArray(after) ||
		before.length !== after.length ||
		!isDeepStrictEqual({ ...previous, content: null }, { ...current, content: null })
	) {
		return false;
	}
	let changed = false;
	for (const [i, item] of after.entries()) {
		if (isDeepStrictEqual(before[i], item)) {
			continue;
		}
		if (!record(item) || item.type !== "tool_result" || !prunedResult(before[i], item)) {
			return false;
		}
		changed = true;
	}
	return changed;
}

/**
 * 只读末尾任务指令和开头的摘要标记。长历史其余位置仅检索工具结果标记，无需重编码消息。
 * @param messages - 下游消息序列
 * @param isDsh - 是否来自 Harness
 */
export function describeSessionMessages(messages: readonly unknown[], isDsh: boolean): SessionMessageDescription {
	const kind = isDsh ? dshRequestKind(messages.at(-1)) : "main";
	if (!isDsh) {
		return { kind: kind, hasPrunedToolResult: false, ...latestCompaction(messages) };
	}
	const hasPrunedToolResult = messages.some(isDshPrunedToolMessage);
	for (let index = 0; index < Math.min(messages.length, 16); index++) {
		const item = messages[index];
		const checkpoint = record(item) && item.role === "user" ? dshCheckpoint(textOf(item.content).trim()) : undefined;
		if (checkpoint) {
			return {
				kind: kind,
				hasPrunedToolResult: hasPrunedToolResult,
				checkpoint: checkpoint,
				checkpointIndex: index,
				checkpointKind: "dsh",
			};
		}
	}
	return { kind: kind, hasPrunedToolResult: hasPrunedToolResult };
}
