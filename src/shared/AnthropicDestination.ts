/**
 * 判断一个最终出站 URL 是否到 Anthropic 官方 API。
 *
 * Claude Code 的计费头只对官方 API 有意义；对其它目的地它会变成共享前缀缓存里
 * 随新会话变化的噪音。判定必须看真实 http(s) URL，不用模型名或 provider 标签，
 * 因为别名可以换目标，Anthropic 适配器也可以把 api_base 指到中转。
 */

/** 唯一认可的 Anthropic 官方 API origin。 */
const OFFICIAL_ANTHROPIC_ORIGIN = "https://api.anthropic.com";

/**
 * @param url - 实际要发送的完整 URL（含路径与查询）
 */
export function isOfficialAnthropicUrl(url: string): boolean {
	try {
		// URL.origin 统一 scheme/host 小写并去掉默认 :443；带自定义端口不会等于官方 origin。
		return new URL(url).origin === OFFICIAL_ANTHROPIC_ORIGIN;
	} catch {
		return false;
	}
}
