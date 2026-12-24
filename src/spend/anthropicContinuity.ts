import { sessionCheckpointId } from "./sessionContinuity";

/** Claude Code 的压缩任务与续接证据，供 Messages 入口按已校验的会话及归属范围匹配。 */
export interface AnthropicContinuity {
	/** 只有末条 user 的独立维护指令才能改变本轮分类。 */
	readonly kind: "main" | "summary";
	/** 去掉追加指令的源快照，不能再复用原末条消息的块标识。 */
	readonly sourceMessages?: unknown[];
	/** 只有成功且完整的摘要才可供后续输入匹配。 */
	readonly outputCheckpoint?: string;
	/** 编排器写入新快照的摘要标识。 */
	readonly checkpoint?: string;
	/** 续接包装必须是第一条用户消息。 */
	readonly checkpointIndex?: number;
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 模板可随客户端更新。只认任务开头、目标、结构要求与收尾同时存在，不依赖字节数或正文片段碰巧提到「摘要」。
function isDirective(value: unknown): boolean {
	if (typeof value !== "string") {
		return false;
	}
	const text = value.trimStart();
	const task = "Your task is to create a detailed summary of the conversation so far";
	if (!/^CRITICAL:\s*Respond with TEXT ONLY\.\s+Do NOT (?:call|use) any tools\b/i.test(text) && !text.startsWith(task)) {
		return false;
	}
	const begin = text.indexOf(task);
	const sections = text.indexOf("Your summary should include", begin);
	const finish = text.indexOf("Please provide your summary based on the conversation so far", sections);
	return (
		begin >= 0 &&
		sections > begin &&
		finish > sections &&
		["<analysis>", "</analysis>", "<summary>", "</summary>"].every((tag) => text.includes(tag))
	);
}

function sourceOfSummary(messages: readonly unknown[]): unknown[] | undefined {
	// 有些客户端在工具结果后追加独立 system 消息。它仍参与前缀核对，
	// 只有紧邻它的最后一条 user 可作为摘要任务。
	const end = messages.at(-1);
	const trailing = record(end) && end.role === "system";
	const last = trailing ? messages.at(-2) : end;
	const keep = trailing ? messages.length - 2 : messages.length - 1;
	if (!record(last) || last.role !== "user") {
		return undefined;
	}
	const parts = Array.isArray(last.content) ? last.content : undefined;
	const tail: unknown = parts?.at(-1);
	if (!isDirective(parts ? (record(tail) && tail.type === "text" ? tail.text : undefined) : last.content)) {
		return undefined;
	}
	if (parts && parts.length > 1) {
		const previous: unknown = parts.at(-2);
		if (!record(previous)) {
			return undefined;
		}
		const content: unknown[] = parts.slice(0, -1);
		// 合并相邻的文本 user 时，客户端在旧块尾部补一个换行。仅对完整维护模板
		// 前的分隔符做逆处理，保留旧正文自身的所有空白和工具结果。
		if (previous.type === "text" && typeof previous.text === "string" && previous.text.endsWith("\n") && messages.length > 1) {
			content[content.length - 1] = { ...previous, text: previous.text.slice(0, -1) };
		} else if (previous.type !== "tool_result") {
			return undefined;
		}
		const source = messages.slice();
		source[keep] = { ...last, content: content };
		return source;
	}
	if (keep <= 0) {
		return undefined;
	}
	return trailing ? [...messages.slice(0, keep), end] : messages.slice(0, keep);
}

function visibleText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.map((part: unknown) => (record(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.join("");
}

function responseCheckpoint(response: unknown, status?: string | null): string | undefined {
	if (
		(status != null && status !== "success") ||
		!record(response) ||
		(response.role !== undefined && response.role !== "assistant") ||
		response.type === "error" ||
		response.error ||
		(response.stop_reason != null && response.stop_reason !== "end_turn" && response.stop_reason !== "stop_sequence")
	) {
		return undefined;
	}
	let text = visibleText(response.content).trim();
	if (text.startsWith("<analysis>")) {
		const end = text.indexOf("</analysis>");
		if (end === -1) {
			return undefined;
		}
		text = text.slice(end + "</analysis>".length).trimStart();
	}
	if (!text.startsWith("<summary>") || !text.endsWith("</summary>")) {
		return undefined;
	}
	const body = text.slice("<summary>".length, -"</summary>".length).trim();
	return body ? sessionCheckpointId(body) : undefined;
}

const INTRO =
	"This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n";
const FOOTER = "\n\nIf you need specific details from before compaction";

function inputCheckpoint(first: unknown): string | undefined {
	if (!record(first) || first.role !== "user") {
		return undefined;
	}
	const content = first.content;
	// 忽略工具结果和混合消息内引用的摘要；续接是整条 user 的机器包装。
	if (Array.isArray(content) && !content.every((p: unknown) => record(p) && p.type === "text" && typeof p.text === "string")) {
		return undefined;
	}
	const text = visibleText(content).trim().replaceAll("\r\n", "\n");
	if (!text.startsWith(INTRO)) {
		return undefined;
	}
	const end = text.lastIndexOf(FOOTER);
	if (
		end <= INTRO.length ||
		!/^[^\n]+read the full transcript at: [^\n]+\n+Continue the conversation from where it left off without asking the user[^\n]+as if the break never happened\.$/.test(
			text.slice(end + FOOTER.length),
		)
	) {
		return undefined;
	}
	const body = text.slice(INTRO.length, end).trim();
	return body ? sessionCheckpointId(body) : undefined;
}

/**
 * 识别 Anthropic Messages 上的摘要任务和新快照。摘要输出只取最终可见 summary 标签内文，
 * 新快照只取包装之间的完整正文；不做子串匹配。常规逐轮追加无需重复读取开头的长摘要。
 * @param messages - 下游 Messages 消息
 * @param response - 下游响应，在途时可以没有
 * @param status - 流水状态
 * @param includeCheckpoint - 仅在首次识别新的输入快照时解析续接
 */
export function describeAnthropicContinuity(
	messages: readonly unknown[],
	response?: unknown,
	status?: string | null,
	includeCheckpoint = true,
): AnthropicContinuity {
	const sourceMessages = sourceOfSummary(messages);
	if (sourceMessages) {
		const outputCheckpoint = responseCheckpoint(response, status);
		return { kind: "summary", sourceMessages: sourceMessages, ...(outputCheckpoint ? { outputCheckpoint: outputCheckpoint } : {}) };
	}
	const checkpoint = includeCheckpoint ? inputCheckpoint(messages[0]) : undefined;
	return checkpoint ? { kind: "main", checkpoint: checkpoint, checkpointIndex: 0 } : { kind: "main" };
}
