import { isDeepStrictEqual } from "node:util";
import { MAX_PLACEHOLDER_LENGTH, PLACEHOLDER_PATTERN, PlaceholderCodec } from "../privacy/PlaceholderCodec";
import type { SessionPath } from "./sessionBranch";

type Snapshot = Pick<SessionPath, "groupKey" | "scopeId" | "messages" | "blockRefs" | "system"> & Partial<Pick<SessionPath, "kind">>;
type JsonObject = Record<string, unknown>;

function object(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 只对分叉处的文本做验证。遇到没有确定分隔的连续占位符或超出预算时，保留原分叉。
const placeholder = new RegExp("^" + PLACEHOLDER_PATTERN.source);
const maxReplacements = 64;
const maxValueLength = 4096;
const maxFieldLength = 512 * 1024;

function verifiedReplacement(left: string, right: string, codec: PlaceholderCodec): boolean {
	if (left.length > maxFieldLength || right.length > maxFieldLength) {
		return false;
	}
	let a = 0,
		b = 0,
		changes = 0;
	while (a < left.length && b < right.length) {
		if (left[a] === right[b]) {
			a++;
			b++;
			continue;
		}
		if (++changes > maxReplacements) {
			return false;
		}
		const maskedOnLeft = left.startsWith("{{", a);
		const masked = maskedOnLeft ? left : right;
		const plain = maskedOnLeft ? right : left;
		const start = maskedOnLeft ? a : b;
		const origin = maskedOnLeft ? b : a;
		const match = placeholder.exec(masked.slice(start, start + MAX_PLACEHOLDER_LENGTH));
		if (!match?.[1]) {
			return false;
		}
		const next = start + match[0].length;
		// 只从下一段未变的文本确定边界，不尝试猜测被替换的值。
		const anchor = masked.slice(next, next + 32).split("{{")[0] ?? "";
		if (!anchor && next !== masked.length) {
			return false;
		}
		const end = anchor ? plain.indexOf(anchor, origin) : plain.length;
		if (end <= origin || end - origin > maxValueLength || codec.token(match[1], plain.slice(origin, end)) !== match[0]) {
			return false;
		}
		a = maskedOnLeft ? next : end;
		b = maskedOnLeft ? end : next;
	}
	return changes > 0 && a === left.length && b === right.length;
}

function metadata(value: JsonObject, field?: string): JsonObject {
	const copy = { ...value };
	if (field) {
		delete copy[field];
	}
	delete copy.cache_control;
	// 部分适配器在重放无签名思考时补一个空串。非空签名仍须逐字匹配。
	if (copy.type === "thinking" && copy.signature === "") {
		delete copy.signature;
	}
	return copy;
}

function sameText(a: unknown, b: unknown, codec?: PlaceholderCodec): boolean {
	return typeof a === "string" && typeof b === "string" && (a === b || (!!codec && verifiedReplacement(a, b, codec)));
}

function sameContent(a: unknown, b: unknown, codec?: PlaceholderCodec, nested = false): boolean {
	if (typeof a === "string" || typeof b === "string") {
		return sameText(a, b, codec);
	}
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
		return false;
	}
	return a.every((before: unknown, i: number) => {
		const after: unknown = b[i];
		if (!object(before) || !object(after) || before.type !== after.type) {
			return false;
		}
		if (before.type === "tool_result" && !nested) {
			return (
				typeof before.tool_use_id === "string" &&
				!!before.tool_use_id &&
				isDeepStrictEqual(metadata(before, "content"), metadata(after, "content")) &&
				sameContent(before.content, after.content, codec, true)
			);
		}
		if (before.type === "text" || (before.type === "thinking" && !nested)) {
			const field = before.type;
			return isDeepStrictEqual(metadata(before, field), metadata(after, field)) && sameText(before[field], after[field], codec);
		}
		// 缓存锚点会随历史向前移动。调用名称、参数和 ID 仍逐字段比较。
		return nested ? isDeepStrictEqual(before, after) : isDeepStrictEqual(metadata(before), metadata(after));
	});
}

// 客户端追加或压缩时可能省掉或恢复早先 assistant 的首个思考块，保留其全部调用。
// 仅有相同文本不足以证明省略，仍须有相同调用及后续多个已完成的工具往返。
function omittedThinking(previous: unknown, current: unknown): boolean {
	if (
		!Array.isArray(previous) ||
		!Array.isArray(current) ||
		previous.length !== current.length + 1 ||
		!object(previous[0]) ||
		previous[0].type !== "thinking" ||
		typeof previous[0].thinking !== "string" ||
		!previous[0].thinking
	) {
		return false;
	}
	return (
		current.length > 0 &&
		current.every((b: unknown) => object(b) && b.type === "tool_use" && typeof b.id === "string" && b.id) &&
		sameContent(previous.slice(1), current)
	);
}

function responseReplayed(previous: unknown, next: unknown): boolean {
	if (
		!object(previous) ||
		!object(next) ||
		previous.role !== "assistant" ||
		next.role !== "assistant" ||
		!Array.isArray(previous.content) ||
		!previous.content.length
	) {
		return false;
	}
	const hasOutput = previous.content.some(
		(block: unknown) =>
			object(block) &&
			((block.type === "text" && typeof block.text === "string" && block.text.trim()) ||
				(block.type === "tool_use" && typeof block.id === "string" && block.id)),
	);
	return hasOutput && sameContent(previous.content, next.content);
}

function sameSystemTemplate(before: unknown, after: unknown): boolean {
	if (!Array.isArray(before) || !Array.isArray(after) || before.length < 2 || before.length !== after.length) {
		return false;
	}
	let changed = 0;
	for (const [i, block] of before.entries()) {
		const other: unknown = after[i];
		if (
			!object(block) ||
			!object(other) ||
			block.type !== "text" ||
			typeof block.text !== "string" ||
			!block.text ||
			typeof other.text !== "string" ||
			!other.text ||
			!isDeepStrictEqual(metadata(block, "text"), metadata(other, "text"))
		) {
			return false;
		}
		if (block.text !== other.text && (i === 0 || ++changed > 1)) {
			return false;
		}
	}
	return changed === 1;
}

function hasSharedToolPairs(messages: readonly unknown[], start: number): boolean {
	const calls = new Set<string>();
	const completed = new Set<string>();
	for (let i = start; i < messages.length; i++) {
		const message = messages[i];
		if (!object(message) || !Array.isArray(message.content)) {
			continue;
		}
		for (const block of message.content) {
			if (message.role === "assistant" && block?.type === "tool_use" && typeof block.id === "string" && block.id) {
				calls.add(block.id);
			} else if (message.role === "user" && block?.type === "tool_result" && calls.has(block.tool_use_id)) {
				completed.add(block.tool_use_id);
				if (completed.size >= 2) {
					return true;
				}
			}
		}
	}
	return false;
}

/**
 * 快照已发生分叉时，核验是否仍是连续工作。仅供 Anthropic Messages 入口调用。
 * 系统指令更新要求原历史完整且下一条助理消息完整复述已记录响应。脱敏引起的差异必须逐处验证，
 * 并在变化后仍有多个相同的工具往返或紧接原响应。不会重写消息或产生新的前缀标识。
 * @param before - 同一归属下的前次主请求
 * @param after - 已去除维护指令的待比较输入
 * @param previousResponse - 前次请求的下游响应，只有比对系统变更或缺少工具证据时需要
 */
export function classifyAnthropicContinuation(
	before: Snapshot,
	after: Snapshot,
	previousResponse?: unknown,
): "tool-retry" | "system-update" | undefined {
	const length = before.messages.length;
	if (before.groupKey !== after.groupKey || before.scopeId !== after.scopeId || length < 3 || length > after.messages.length) {
		return undefined;
	}
	const systemChanged = !isDeepStrictEqual(before.system, after.system) && !sameContent(before.system, after.system);
	if (systemChanged && !sameSystemTemplate(before.system, after.system)) {
		return undefined;
	}
	let codec: PlaceholderCodec | undefined;
	let lastChange = -1;
	let omitted = false;
	for (let i = 0; i < length; i++) {
		const a = before.messages[i],
			b = after.messages[i];
		// 去除尾部维护指令后，最后一项可能已不对应原请求的引用。
		if (i + 1 < length && before.blockRefs?.[i] && before.blockRefs[i] === after.blockRefs?.[i]) {
			continue;
		}
		if (a === b || isDeepStrictEqual(a, b)) {
			continue;
		}
		if (!object(a) || !object(b) || !isDeepStrictEqual(metadata(a, "content"), metadata(b, "content"))) {
			return undefined;
		}
		if (sameContent(a.content, b.content)) {
			continue;
		}
		if (
			(after.kind === "summary" || length < after.messages.length) &&
			a.role === "assistant" &&
			(omittedThinking(a.content, b.content) || omittedThinking(b.content, a.content))
		) {
			omitted = true;
			lastChange = i;
			continue;
		}
		// 验证器只活在本次比较中，避免把还原前的文本放进进程级缓存。
		codec ??= new PlaceholderCodec();
		if (!sameContent(a.content, b.content, codec)) {
			return undefined;
		}
		lastChange = i;
	}
	if (!systemChanged && lastChange < 0) {
		return undefined;
	}
	if (!systemChanged && hasSharedToolPairs(before.messages, lastChange + 1)) {
		return "tool-retry";
	}
	if (omitted) {
		return undefined;
	}
	const followUp = after.messages[length + 1];
	if (object(followUp) && followUp.role === "user" && responseReplayed(previousResponse, after.messages[length])) {
		return systemChanged ? "system-update" : "tool-retry";
	}
	return undefined;
}
