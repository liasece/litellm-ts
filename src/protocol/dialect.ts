/**
 * 上游方言（dialect）。
 *
 * 网关向下游只提供四种官方协议，但订阅供应商的上游并不总是原样说这些协议：Codex
 * 只开 Responses，Claude 只开 Messages，Antigravity 在 Gemini 外面套一层 Cloud Code
 * 信封，CommandCode 对 Claude 家族只开 Messages。这些差异过去只体现为「route() 返回
 * 一个协议名，再在 build() 或 transform* 钩子里打补丁」，读代码时看不出总共有几种
 * 方言，也说不清某个请求到底走了哪一种。
 *
 * 这里把方言提升成一个有名字的值。`base` 是它在线上说的官方协议，响应方向直接复用该
 * 协议的反向转换；`name` 是 `<供应商>.<协议>` 形式，随上游计划一起流下去，日志与测试
 * 可以按它区分「官方 Responses 出错」和「CommandCode 的 Responses 出错」。
 *
 * 方言不进入 `pairs` 矩阵，因为它没有自己的反向转换：上游回的仍然是 base 协议的报文，
 * 最多多一层要拆开的信封，那层信封由供应商适配器的响应钩子处理。这条约定保证了
 * 「向下游只提供官方协议」不会因为方言增加而破口。
 */

import type { WireProtocol } from "./types";

/** 一档上游方言：某个供应商实际使用的一种官方协议。 */
export interface WireDialect {
	/** 方言名，形如 `codex.responses`；写进上游计划，用于日志与测试区分来源。 */
	readonly name: string;
	/** 线上实际使用的官方协议；响应方向复用它的反向转换。 */
	readonly base: WireProtocol;
}

/** 方言名的形状：小写供应商标识、一个点、协议名。 */
const DIALECT_NAME = /^[a-z][a-z0-9-]*\.[a-z]+$/;

/**
 * 构造一档上游方言。
 *
 * 名字与 base 的关系由这里保证，避免调用方把 `codex.responses` 配到 `chat` 上之后，
 * 日志里出现一个和实际报文对不上的名字。名字或后缀不合法时直接抛错：方言是写死的
 * 配置，配错应该在启动或测试时就暴露，而不是等到线上请求。
 * @param name - 方言名，形如 `<供应商>.<协议>`
 * @param base - 该方言使用的官方协议
 * @returns 方言值
 * @throws Error 名字不符合 `<供应商>.<协议>` 形式，或后缀与协议不一致时抛出
 */
export function wireDialect(name: string, base: WireProtocol): WireDialect {
	if (!DIALECT_NAME.test(name)) {
		throw new Error(`方言名不合法：${name}`);
	}
	if (!name.endsWith(`.${base}`)) {
		throw new Error(`方言名 ${name} 与协议 ${base} 不一致`);
	}
	return { name: name, base: base };
}
