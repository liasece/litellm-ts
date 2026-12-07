/**
 * 协议翻译的派发层。
 *
 * 每对协议各有一个直连转换模块，这里只按「入口协议 → 上游协议」查表。
 * 同协议不查表：客户端和上游说同一种话时，原样透传只替换模型名，避免转换器
 * 把客户端已经写对的字段再解释一遍。
 */

import type { PairModule, ProtocolEvent, ProtocolPair, StreamTranslator, TranslationContext, WireProtocol } from "./types";
import { chatToGemini } from "./pairs/chat-to-gemini";
import { chatToMessages } from "./pairs/chat-to-messages";
import { chatToResponses } from "./pairs/chat-to-responses";
import { geminiToChat } from "./pairs/gemini-to-chat";
import { geminiToMessages } from "./pairs/gemini-to-messages";
import { geminiToResponses } from "./pairs/gemini-to-responses";
import { messagesToChat } from "./pairs/messages-to-chat";
import { messagesToGemini } from "./pairs/messages-to-gemini";
import { messagesToResponses } from "./pairs/messages-to-responses";
import { responsesToChat } from "./pairs/responses-to-chat";
import { responsesToGemini } from "./pairs/responses-to-gemini";
import { responsesToMessages } from "./pairs/responses-to-messages";

/**
 * 全量协议对登记表。
 *
 * 用 Record<ProtocolPair, PairModule> 而不是可选映射：新增第五种协议时，类型检查
 * 会要求补齐所有方向，不能悄悄退回某条旁路。
 */
const PAIRS: Record<ProtocolPair, PairModule> = {
	"chat->messages": chatToMessages,
	"chat->responses": chatToResponses,
	"chat->gemini": chatToGemini,
	"messages->chat": messagesToChat,
	"messages->responses": messagesToResponses,
	"messages->gemini": messagesToGemini,
	"responses->chat": responsesToChat,
	"responses->messages": responsesToMessages,
	"responses->gemini": responsesToGemini,
	"gemini->chat": geminiToChat,
	"gemini->messages": geminiToMessages,
	"gemini->responses": geminiToResponses,
};

/**
 * 查表取得一对转换器；同协议调用方必须自己短路。
 * @param inbound - 入口协议
 * @param upstream - 上游协议
 */
function pairFor(inbound: WireProtocol, upstream: WireProtocol): PairModule {
	const key = `${inbound}->${upstream}` as ProtocolPair;
	return PAIRS[key];
}

/**
 * 把入口协议请求体翻译成上游协议请求体。
 * @param inbound - 入口协议
 * @param upstream - 上游协议
 * @param body - 入口请求体
 * @param context - 模型映射
 */
export function translateRequest(
	inbound: WireProtocol,
	upstream: WireProtocol,
	body: Record<string, unknown>,
	context: TranslationContext,
): Record<string, unknown> {
	if (inbound === upstream) {
		return { ...body, model: context.upstreamModel };
	}
	return pairFor(inbound, upstream).request(body, context);
}

/**
 * 把上游非流式响应体翻译回入口协议。
 * @param inbound - 入口协议
 * @param upstream - 上游协议
 * @param body - 上游响应体
 * @param context - 模型映射
 */
export function translateResponse(
	inbound: WireProtocol,
	upstream: WireProtocol,
	body: Record<string, unknown>,
	context: TranslationContext,
): Record<string, unknown> {
	if (inbound === upstream) {
		return { ...body, model: context.model };
	}
	return pairFor(inbound, upstream).response(body, context);
}

/**
 * 创建有状态的流式翻译器。
 * @param inbound - 入口协议
 * @param upstream - 上游协议
 * @param context - 模型映射与终止帧选项
 */
export function createStreamTranslator(inbound: WireProtocol, upstream: WireProtocol, context: TranslationContext): StreamTranslator {
	if (inbound === upstream) {
		return { push: (event: ProtocolEvent): ProtocolEvent[] => [event], flush: (): ProtocolEvent[] => [] };
	}
	return pairFor(inbound, upstream).stream(context);
}
