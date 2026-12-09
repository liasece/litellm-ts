/**
 * Antigravity Hub 客户端版本的动态解析。
 *
 * Cloud Code 把 `antigravity/hub/<version> (... cl=<changelist>)` 这串 User-Agent
 * 当作客户端身份：版本落后会被拒绝访问新模型，版本与 changelist 配错则更像伪造。
 * 所以版本不能写死在常量里，而要跟官方 Hub 自动更新清单走。
 *
 * 三条规则：
 *
 * - 版本有下限：低于 {@link ANTIGRAVITY_FALLBACK_CLIENT_VERSION} 的版本一律按回退值上报，
 *   因为 Cloud Code 不认 2.23.0 以下的客户端。
 * - changelist 属于具体构建：清单里查不到的新版本不能凭空配一个 CL，只能退回「已映射的
 *   最高版本 + 它的 CL」，否则等于把新版本号配到旧构建的 CL 上。
 * - 刷新是旁路：请求路径只读内存里的当前值，拉取失败保留上一次的值或回退值，绝不让
 *   一次网络抖动变成推理失败。
 */

import { logger } from "../../../core/utils/logger";
import {
	ANTIGRAVITY_FALLBACK_CLIENT_VERSION,
	ANTIGRAVITY_HUB_CHANGELISTS,
	ANTIGRAVITY_HUB_MANIFEST_URL,
	ANTIGRAVITY_HUB_PLATFORM,
} from "./antigravityConstants";

/** 一次解析得到的客户端身份。 */
export interface AntigravityClientIdentity {
	/** 上报的 Hub 版本。 */
	readonly version: string;
	/** 版本对应的 Hub changelist；空串表示清单里没有可信映射。 */
	readonly changelist: string;
}

/** 版本缓存的有效期；与 Go 实现的 6 小时一致。 */
const VERSION_TTL_MS = 6 * 60 * 60_000;

/** 拉取清单的超时；清单只有一个字段，慢于这个时间说明网络有问题。 */
const MANIFEST_TIMEOUT_MS = 10_000;

/** 清单响应体上限；正常响应不足 100 字节。 */
const MANIFEST_MAX_BYTES = 4_096;

/** 回退身份：拉不到清单、或清单版本无法解析时使用。 */
const FALLBACK_IDENTITY: AntigravityClientIdentity = {
	version: ANTIGRAVITY_FALLBACK_CLIENT_VERSION,
	changelist: ANTIGRAVITY_HUB_CHANGELISTS[ANTIGRAVITY_FALLBACK_CLIENT_VERSION] ?? "",
};

/** 当前使用的身份；初始为回退值。 */
let currentIdentity: AntigravityClientIdentity = FALLBACK_IDENTITY;

/** 当前身份的过期时间戳；0 表示从未成功拉取。 */
let identityExpiresAt = 0;

/** 进行中的刷新；同一时刻只允许一次拉取。 */
let refreshInFlight: Promise<void> | undefined;

/**
 * 是否已经由运行时显式启动过刷新。
 *
 * 请求路径只在启动过之后才顺便续期：单元测试和一次性脚本直接调用适配器时不该偷偷
 * 打外部请求，否则它们的 fetch 断言会被一个与用例无关的清单请求打乱。
 */
let refreshEnabled = false;

/** 解析成数字的三段版本。 */
type SemVer = readonly [number, number, number];

/**
 * 把版本串解析成三段数字。
 * @param version - 形如 `2.37.0` 的版本
 * @returns 三段数字；不合法时缺省
 */
function parseSemVer(version: string): SemVer | undefined {
	const matched = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
	if (!matched) {
		return undefined;
	}
	return [Number(matched[1]), Number(matched[2]), Number(matched[3])];
}

/**
 * 比较两个版本。
 * @param left - 左值
 * @param right - 右值
 * @returns 负数表示 left 更小
 */
function compareSemVer(left: SemVer, right: SemVer): number {
	for (let index = 0; index < 3; index += 1) {
		const delta = (left[index] ?? 0) - (right[index] ?? 0);
		if (delta !== 0) {
			return delta;
		}
	}
	return 0;
}

/**
 * 把版本抬到允许上报的下限。
 * @param version - 待上报的版本
 * @returns 不低于下限的版本；无法解析时返回回退版本
 */
function clampToFloor(version: string): string {
	const parsed = parseSemVer(version);
	if (!parsed) {
		return ANTIGRAVITY_FALLBACK_CLIENT_VERSION;
	}
	const floor = parseSemVer(ANTIGRAVITY_FALLBACK_CLIENT_VERSION);
	if (floor && compareSemVer(parsed, floor) < 0) {
		return ANTIGRAVITY_FALLBACK_CLIENT_VERSION;
	}
	return version.trim();
}

/**
 * 在映射表里找已记录的最高版本。
 * @returns 最高版本与它的 changelist；表为空时缺省
 */
function highestMappedIdentity(): AntigravityClientIdentity | undefined {
	let bestVersion: string | undefined;
	let bestSemVer: SemVer | undefined;
	let bestChangelist = "";
	for (const [version, changelist] of Object.entries(ANTIGRAVITY_HUB_CHANGELISTS)) {
		if (!changelist) {
			continue;
		}
		const parsed = parseSemVer(version);
		if (!parsed) {
			continue;
		}
		if (!bestSemVer || compareSemVer(parsed, bestSemVer) > 0) {
			bestVersion = version;
			bestSemVer = parsed;
			bestChangelist = changelist;
		}
	}
	return bestVersion === undefined ? undefined : { version: bestVersion, changelist: bestChangelist };
}

/**
 * 把一个版本解析成可上报的身份。
 *
 * 版本先抬到下限；映射表里有就用表里的 CL，没有就退回已映射的最高版本与其 CL。
 * @param version - 清单里读到的版本
 * @returns 客户端身份
 */
export function resolveAntigravityClientIdentity(version: string): AntigravityClientIdentity {
	const clamped = clampToFloor(version);
	const changelist = ANTIGRAVITY_HUB_CHANGELISTS[clamped];
	if (changelist) {
		return { version: clamped, changelist: changelist };
	}
	return highestMappedIdentity() ?? FALLBACK_IDENTITY;
}

/**
 * 拼出 Antigravity 家族 User-Agent。
 * @param identity - 客户端身份
 * @returns User-Agent
 */
export function antigravityUserAgent(identity: AntigravityClientIdentity): string {
	const base = `antigravity/hub/${identity.version} (aidev_client; ${ANTIGRAVITY_HUB_PLATFORM}`;
	if (!identity.changelist) {
		return `${base})`;
	}
	return `${base}; cl=${identity.changelist})`;
}

/**
 * 读当前客户端身份；请求路径只调用这个，不做网络。
 */
export function currentAntigravityClientIdentity(): AntigravityClientIdentity {
	return currentIdentity;
}

/**
 * 读当前 User-Agent。
 */
export function currentAntigravityUserAgent(): string {
	return antigravityUserAgent(currentIdentity);
}

/**
 * 读当前版本号；控制面 metadata 用它上报 `ide_version`。
 */
export function currentAntigravityClientVersion(): string {
	return currentIdentity.version;
}

/**
 * 从 Hub 更新清单里读出版本号。
 *
 * 清单是 electron-builder 生成的 YAML，这里只取顶层 `version` 一行，不为一个字段引入
 * YAML 解析依赖。
 * @param raw - 清单原文
 * @returns 版本号；没有合法版本时缺省
 */
export function parseAntigravityHubManifestVersion(raw: string): string | undefined {
	const matched = /^version:[ \t]*['"]?([0-9]+\.[0-9]+\.[0-9]+)['"]?[ \t]*$/m.exec(raw);
	return matched?.[1];
}

/**
 * 立刻拉一次清单并更新缓存。
 *
 * 任何失败都只保留原值：版本是伪装信号，不是功能依赖，拉不到就用回退值。
 * @param fetchImpl - 注入的 fetch；缺省使用全局 fetch
 */
export async function refreshAntigravityClientIdentity(fetchImpl: typeof fetch = fetch): Promise<void> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), MANIFEST_TIMEOUT_MS);
	try {
		const response = await fetchImpl(ANTIGRAVITY_HUB_MANIFEST_URL, {
			method: "GET",
			headers: { "User-Agent": "electron-builder", "Cache-Control": "no-cache" },
			signal: controller.signal,
		});
		if (!response.ok) {
			logger.warn("Antigravity 客户端版本清单返回异常状态，继续使用当前版本", { status: response.status });
			return;
		}
		const text = (await response.text()).slice(0, MANIFEST_MAX_BYTES);
		const version = parseAntigravityHubManifestVersion(text);
		if (!version) {
			logger.warn("Antigravity 客户端版本清单里没有合法版本号，继续使用当前版本");
			return;
		}
		currentIdentity = resolveAntigravityClientIdentity(version);
		identityExpiresAt = Date.now() + VERSION_TTL_MS;
		// 版本是伪装信号而不是功能依赖：记录下来，才能在发布后确认这条链路真的通了。
		logger.info("Antigravity 客户端版本已刷新", {
			manifestVersion: version,
			version: currentIdentity.version,
			changelist: currentIdentity.changelist,
		});
	} catch (error) {
		logger.warn("Antigravity 客户端版本清单拉取失败，继续使用当前版本", {
			error: error instanceof Error ? error.message : String(error),
		});
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 缓存过期时在后台刷新一次。
 *
 * 调用方不等待结果：推理请求用当前值继续，刷新完成后下一个请求自然拿到新版本。
 * 并发调用合并成一次拉取，避免高峰期每个请求都打一次清单地址。
 * @param fetchImpl - 注入的 fetch；缺省使用全局 fetch
 */
export function ensureAntigravityClientIdentity(fetchImpl: typeof fetch = fetch): void {
	if (!refreshEnabled || Date.now() < identityExpiresAt || refreshInFlight) {
		return;
	}
	const pending = refreshAntigravityClientIdentity(fetchImpl).finally(() => {
		refreshInFlight = undefined;
	});
	refreshInFlight = pending;
	// 刷新是旁路，任何异常都不能变成未处理拒绝。
	void pending.catch(() => undefined);
}

/**
 * 启动版本刷新：立刻拉一次，并允许请求路径在缓存过期后续期。
 *
 * 由订阅运行时在启动阶段调用，与 Go 实现的后台更新器对应。拉取失败只保留回退版本，
 * 不影响订阅账号可用性。
 * @param fetchImpl - 注入的 fetch；缺省使用全局 fetch
 */
export async function startAntigravityClientIdentityRefresh(fetchImpl: typeof fetch = fetch): Promise<void> {
	refreshEnabled = true;
	await refreshAntigravityClientIdentity(fetchImpl);
}

/**
 * 清空版本缓存；仅供测试隔离使用。
 */
export function resetAntigravityClientIdentityForTests(): void {
	currentIdentity = FALLBACK_IDENTITY;
	identityExpiresAt = 0;
	refreshInFlight = undefined;
	refreshEnabled = false;
}
