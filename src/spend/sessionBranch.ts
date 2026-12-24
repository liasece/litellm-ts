import { describeAnthropicContinuity } from "./anthropicContinuity";
import { sessionConversation } from "./sessionProtocol";
import {
	isDshClient,
	isPrunedToolContinuation,
	describeSessionMessages,
	summaryResponseId,
	codexOutputCheckpoint,
} from "./sessionContinuity";
import { createHash } from "node:crypto";
import { canonicalJson, isMissingSpendLogBlockRef, SPEND_LOG_MESSAGE_REF_KEY } from "./SpendLogBlocks";

/**
 * 只在协议定义的位置处理缓存标记。工具参数和返回的业务对象必须逐字参与比较。
 * @param value - 单个协议内容块
 */
function stripCache(value: unknown): unknown {
	if (!record(value)) {
		return value;
	}
	const copy = { ...value };
	delete copy.cache_control;
	return copy;
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function digest(value: string): string {
	return createHash("sha256").update(value, "utf8").digest().subarray(0, 16).toString("base64url");
}

/**
 * 单条消息身份不含顺序。相同文本的字符串和单 text 块表示应相同。
 * @param message - 单条下游消息
 */
export function lineageBlockId(message: unknown): string {
	if (!record(message)) {
		return digest(canonicalJson(message));
	}
	const normalized = { ...message };
	delete normalized.cache_control;
	if (typeof message.content === "string") {
		normalized.content = [{ type: "text", text: message.content }];
	} else if (Array.isArray(message.content)) {
		normalized.content = message.content.map(stripCache);
	}
	return digest(canonicalJson(normalized));
}

// 仅缓存本服务已经编码的块标识，绝不使用下游在消息里提供的引用。缓存不持有正文。
const normalizedIds = new Map<string, string>();
function cachedMessageId(message: unknown, blockId: unknown): string {
	if (typeof blockId !== "string") {
		return lineageBlockId(message);
	}
	const known = normalizedIds.get(blockId);
	if (known) {
		return known;
	}
	const id = lineageBlockId(message);
	if (normalizedIds.size >= 65536) {
		normalizedIds.delete(normalizedIds.keys().next().value!);
	}
	normalizedIds.set(blockId, id);
	return id;
}

/** 仅接收已经按持久化策略裁剪过的数据；没有快照时不推测分支。 */
export interface SessionInput {
	/** 待归并的流水主键。 */
	readonly request_id: string;
	/** 区分对话、批量补全和向量输入。 */
	readonly call_type: string;
	/** 流水中持久化的密钥归属。 */
	readonly api_key: string;
	/** 请求所属团队。 */
	readonly team_id?: string | null;
	/** 请求所属组织。 */
	readonly organization_id?: string | null;
	/** 密钥关联的内部用户。 */
	readonly user?: string | null;
	/** 下游声明的最终用户。 */
	readonly end_user?: string | null;
	/** 可还原的下游消息快照。 */
	readonly messages: unknown;
	/** 补取协议级指令及中断请求的输入。 */
	readonly proxy_server_request: unknown;
	/** 持久化的规范会话键。 */
	readonly groupKey: unknown;
	/** 摘要与压缩的响应可用于确认下一段快照的起点。 */
	readonly response?: unknown;
	/** 失败或中断的部分输出不能用作摘要。 */
	readonly status?: string | null;
}
/** 有序前缀由归属范围与消息序列共同确定。 */
export interface SessionPath {
	/** 持久化的规范会话键。 */
	readonly groupKey: string;
	/** 会话与访问主体的联合身份。 */
	readonly scopeId: string;
	/** 逐个消息位置的前缀标识。 */
	readonly prefixes: string[];
	/** 上一请求与当前序列相同的前缀长度，仅作为数据库快速探测提示。 */
	readonly anchorDepth: number;
	/** 请求级引用，仅发生新分叉时检查，绝不放入跨请求缓存。 */
	readonly messages: readonly unknown[];
	/** 已有可信块引用时，可直接跳过未改变的历史位置。 */
	readonly blockRefs?: readonly string[];
	/** 顶层系统消息会参与对齐。 */
	readonly system?: unknown;
	/** 专用协议标记，不能赋予额外权限。 */
	readonly dsh: boolean;
	/** Messages 的摘要指令与工具结果可能在同一条 user 消息里。 */
	readonly anthropic?: boolean;
	/** 必须来自已结算的断连状态，不能用缺少响应来推测。 */
	readonly clientDisconnected?: boolean;
	/** 已结算的重启中断，供核对工具结果后的重试指令。 */
	readonly serverRestart?: boolean;
	/** 只在需要校验跨快照续接的读取中提供，不进入缓存。 */
	readonly response?: unknown;
	/** 维护任务不推进主会话的消息前缀。 */
	readonly kind: "main" | "summary" | "suggestion" | "compact";
	/** 供下个上下文精确匹配的摘要标识。 */
	readonly outputCheckpoint?: string;
}

// 只保留可信块引用和摘要。缓存即使来自未提交事务，也必须由数据库复核末端。
const tips = new Map<string, { refs: readonly string[]; prefixes: readonly string[] }>();
const maxTipItems = 64000;
let tipItems = 0;
function rememberTip(seed: string, refs: readonly string[], prefixes: readonly string[]) {
	const old = tips.get(seed);
	if (old) {
		tipItems -= old.refs.length;
		tips.delete(seed);
	}
	if (refs.length > maxTipItems) {
		return;
	}
	while (tipItems + refs.length > maxTipItems || tips.size >= 256) {
		const first = tips.keys().next().value!;
		tipItems -= tips.get(first)!.refs.length;
		tips.delete(first);
	}
	tips.set(seed, { refs: refs.slice(), prefixes: prefixes.slice() });
	tipItems += refs.length;
}

/**
 * 仅当原有序列除工具消息的可验证裁剪外完全一致，才能延续。
 * 同一调用标识的返回值若真的变了，仍须保留分叉。
 * @param before - 较早的快照
 * @param after - 可能经过裁剪的新快照
 */
export function isPrunedExtension(before: SessionPath, after: SessionPath): boolean {
	if (
		!before.dsh ||
		!after.dsh ||
		before.scopeId !== after.scopeId ||
		before.messages.length > after.messages.length ||
		canonicalJson(before.system) !== canonicalJson(after.system)
	) {
		return false;
	}
	let changed = false;
	for (let i = 0; i < before.messages.length; i++) {
		if (before.blockRefs?.[i] && before.blockRefs[i] === after.blockRefs?.[i]) {
			continue;
		}
		const a = before.messages[i],
			b = after.messages[i];
		if (a === b || lineageBlockId(a) === lineageBlockId(b)) {
			continue;
		}
		if (!isPrunedToolContinuation(a, b)) {
			return false;
		}
		changed = true;
	}
	return changed;
}

/**
 * 用归属范围和会话键作为起点，顺序追加独立消息标识。路径摘要用于前缀查找，
 * 不能反过来当消息块 ID。原始块只需在首次出现时做协议归一化。
 * @param row - 落库口径的身份与已还原的内容
 * @param encodedMessages - 写入端或数据库提供的可信引用列
 */
export function buildSessionPath(row: SessionInput, encodedMessages?: unknown): SessionPath | null {
	const groupKey = row.groupKey;
	if (typeof groupKey !== "string" || !/^[sc]:.+/.test(groupKey)) {
		return null;
	}
	const conversation = sessionConversation(row.call_type, row.proxy_server_request, row.messages);
	if (!conversation) {
		return null;
	}
	const { protocol, messages: original, system } = conversation;
	const responses = protocol === "responses" || protocol === "compact";
	if (
		!Array.isArray(original) ||
		!original.length ||
		original.some(
			(item) =>
				!record(item) ||
				isMissingSpendLogBlockRef(item) ||
				(typeof item.role !== "string" && (!responses || typeof item.type !== "string")),
		)
	) {
		return null;
	}
	const dsh = isDshClient(row.proxy_server_request);
	const anthropic = protocol === "messages" && !dsh;
	const maintenance = anthropic ? describeAnthropicContinuity(original, row.response, row.status, false) : undefined;
	const messages = maintenance?.sourceMessages ?? original;
	if (!messages.length) {
		return null;
	}
	const storedRefs = record(encodedMessages) ? encodedMessages[SPEND_LOG_MESSAGE_REF_KEY] : undefined;
	// 合并在最后一个 user 块的摘要指令已被移除。原引用仍指向完整请求，
	// 不能用它缓存改写过的末项，否则普通消息会被误判为摘要或反过来。
	const refs =
		Array.isArray(storedRefs) && storedRefs.length === original.length
			? maintenance?.sourceMessages
				? storedRefs.slice(0, Math.max(0, messages.length - 2))
				: storedRefs
			: undefined;
	const scopeId = digest(
		canonicalJson([groupKey, row.organization_id ?? null, row.team_id ?? null, row.api_key, row.user ?? "", row.end_user ?? null]),
	);
	// 增量 Responses 若只有 previous_response_id，不能把本次相同的短输入误认成另一上下文。
	let previous =
		typeof conversation.previous === "string" && conversation.previous
			? digest(scopeId + "|response|" + conversation.previous)
			: scopeId;
	const prefixes: string[] = [];
	const append = (id: string) => {
		previous = digest(previous + id);
		prefixes.push(previous);
	};

	if (isMissingSpendLogBlockRef(system)) {
		return null;
	}
	if (typeof system === "string" || Array.isArray(system)) {
		append(lineageBlockId({ role: "system", content: system }));
	}
	const offset = prefixes.length;
	const seed = previous;
	const reusable = refs !== undefined;
	const cached = reusable ? tips.get(seed) : undefined;
	let shared = 0;
	if (cached && reusable) {
		while (shared < refs.length && shared < cached.refs.length && refs[shared] === cached.refs[shared]) {
			previous = cached.prefixes[offset + shared]!;
			prefixes.push(previous);
			shared++;
		}
	}
	for (let i = shared; i < messages.length; i++) {
		append(cachedMessageId(messages[i], reusable ? refs[i] : undefined));
	}
	const kind =
		protocol === "compact" ? "compact" : dsh ? describeSessionMessages(messages.slice(-1), true).kind : (maintenance?.kind ?? "main");
	if (reusable && kind === "main") {
		rememberTip(seed, refs, prefixes);
	}
	const outputCheckpoint = anthropic
		? maintenance?.outputCheckpoint
		: kind === "summary"
			? summaryResponseId(row.response)
			: responses
				? codexOutputCheckpoint(row.response)
				: undefined;
	return {
		groupKey: groupKey,
		scopeId: scopeId,
		prefixes: prefixes,
		anchorDepth: shared ? offset + shared : 0,
		blockRefs: reusable ? refs : undefined,
		messages: messages,
		system: system,
		dsh: dsh,
		anthropic: anthropic,
		kind: kind,
		outputCheckpoint: outputCheckpoint,
	};
}
