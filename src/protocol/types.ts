/**
 * 协议转换的公共契约。
 *
 * 每种「入口协议 → 上游协议」的组合各有一个转换模块，模块内部直接完成两侧字段的映射，
 * 不经过任何中间表示。这样读一个文件就能看到一次转换的全貌，也不会出现「中间层表达不了
 * 某个字段、于是到处挂钩子」的情况。
 *
 * 同协议请求不进入这里，由派发层原样透传并只替换模型名。
 */

/** 网关承认的四种线协议。 */
export type WireProtocol = "chat" | "messages" | "responses" | "gemini";

/** 一对有方向的转换：客户端用 inbound 说话，上游用 upstream 说话。 */
export type ProtocolPair =
	| "chat->messages"
	| "chat->responses"
	| "chat->gemini"
	| "messages->chat"
	| "messages->responses"
	| "messages->gemini"
	| "responses->chat"
	| "responses->messages"
	| "responses->gemini"
	| "gemini->chat"
	| "gemini->messages"
	| "gemini->responses";

/** SSE 事件中的数据载荷；非 JSON 行（如 [DONE]）保留字符串。 */
export type ProtocolPayload = Record<string, unknown> | string;

/** 一条协议事件；event 对应 SSE 的 event: 字段。 */
export interface ProtocolEvent {
	/** SSE 事件名；chat 流通常没有。 */
	readonly event?: string;
	/** JSON 对象或原始字符串。 */
	readonly data: ProtocolPayload;
}

/** 一次转换需要的上下文。 */
export interface TranslationContext {
	/** 客户端请求里的模型名；回填响应时用它，保证客户端只看到自己认识的模型。 */
	readonly model: string;
	/** 上游模型名；写进上游请求体。 */
	readonly upstreamModel: string;
	/**
	 * 原始入口请求体。
	 *
	 * 响应方向有时需要回看请求里没有进入 wire 的映射信息（例如 custom 工具被折成
	 * 哪个 Chat 函数名）。缺省表示调用方没有提供；转换器必须照常工作。
	 */
	readonly requestBody?: Record<string, unknown>;
	/** chat 流收尾是否补 [DONE]；只有入口是 chat 时使用。 */
	readonly includeDone?: boolean;
}

/** 请求体翻译：入口协议请求体 → 上游协议请求体。 */
export type RequestTranslator = (body: Record<string, unknown>, context: TranslationContext) => Record<string, unknown>;

/** 响应体翻译：上游协议响应体 → 入口协议响应体。 */
export type ResponseTranslator = (body: Record<string, unknown>, context: TranslationContext) => Record<string, unknown>;

/** 有状态的流式翻译器；一条上游流对应一个实例。 */
export interface StreamTranslator {
	/**
	 * 输入一条上游事件，返回零到多条入口协议事件。
	 * @param event - 上游事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[];
	/** 上游结束后冲刷终止事件。 */
	flush(): ProtocolEvent[];
}

/** 流式翻译器工厂。 */
export type StreamTranslatorFactory = (context: TranslationContext) => StreamTranslator;

/** 一对协议的完整转换能力。 */
export interface PairModule {
	/** 入口请求 → 上游请求 */
	readonly request: RequestTranslator;
	/** 上游响应 → 入口响应 */
	readonly response: ResponseTranslator;
	/** 上游流 → 入口流 */
	readonly stream: StreamTranslatorFactory;
}
