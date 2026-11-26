/**
 * 时间线图片的按需读取凭证与原始字节定位。
 *
 * 大图 inline 进时间线 JSON 会把首屏推到几十 MB；时间线只保留一个短引用，浏览器再按
 * 引用向 `/spend/logs/session/image/:token` 取原图。引用使用进程内随机密钥签名并带
 * 过期时间，因此这个入口可以挂在无鉴权中间件的 publicRouter 上：凭证本身只在通过
 * 日志可见性检查后由时间线响应签发，不能凭 request_id/hash 自行构造。
 *
 * 凭证不绑定用户，泄露后在同一过期窗口内可被复用，这与预签名 URL 的边界一致。当前
 * 服务是单实例，重启后旧 URL 失效并由页面重新拉取时间线；改成多实例时需要把密钥
 * 换成共享密钥，否则另一实例无法验签。
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** 图片按需读取端点；路径只在这里定义一次，前端按 API base 拼接。 */
export const SESSION_TIMELINE_IMAGE_PATH = "/spend/logs/session/image";

/** 签名密钥只活在本进程；重启后旧引用失效，页面重新拉时间线即可。 */
const IMAGE_TOKEN_SECRET = randomBytes(32);

/** 凭证有效期：足够页面加载与预览，又限制复制链接后的可读时间。 */
const IMAGE_TOKEN_TTL_SECONDS = 2 * 60 * 60;

/** 只允许浏览器能直接渲染、且不会执行脚本的栅格格式。 */
const RASTER_IMAGE_MIME = /^(?:image\/(?:png|jpe?g|webp|gif))$/i;

/** data URI 的 base64 形式；允许前缀里带 charset 等参数。 */
const BASE64_IMAGE_DATA_URI = /^data:(image\/(?:png|jpe?g|webp|gif))(?:;[^,]*)?;base64,([\s\S]+)$/i;

/** 原始图片可能只存 base64 的响应字段；按字段名判断，避免对整份正文做无意义哈希。 */
const BASE64_IMAGE_FIELDS = new Set(["b64_json", "base64", "result", "data", "image", "image_url", "url", "output", "content"]);

/** 已验签的图片引用。 */
export interface SessionTimelineImageToken {
	/** 产生该图片的 SpendLogs.request_id。 */
	readonly requestId: string;
	/** 原始 data URI（去掉首尾空白）的 SHA-256 十六进制摘要。 */
	readonly contentHash: string;
	/** 图片 MIME；用于从只存 base64 的响应字段还原 data URI。 */
	readonly mimeType: string;
	/** 过期时刻（Unix 秒）。 */
	readonly expiresAt: number;
}

/** 解码后的图片响应。 */
export interface DecodedSessionTimelineImage {
	/** 规范化后的栅格 MIME。 */
	readonly mimeType: string;
	/** 图片字节。 */
	readonly bytes: Buffer;
}

interface RawImageToken {
	readonly r: string;
	readonly h: string;
	readonly m: string;
	readonly e: number;
}

/**
 * 计算图片引用的内容摘要。
 * @param source - 已 trim 的 data URI
 */
export function sessionTimelineImageHash(source: string): string {
	return createHash("sha256").update(source, "utf8").digest("hex");
}

/**
 * 为一张已经通过时间线可见性检查的图片签发短时引用。
 * @param requestId - 图片所属请求
 * @param contentHash - 原始 data URI 摘要
 * @param mimeType - 图片 MIME
 * @param now - 当前时间，测试可注入
 */
export function createSessionTimelineImageToken(
	requestId: string,
	contentHash: string,
	mimeType: string,
	now: number = Date.now(),
): string {
	const payload: RawImageToken = {
		r: requestId,
		h: contentHash,
		m: normalizeImageMime(mimeType) ?? mimeType,
		e: Math.floor(now / 1000) + IMAGE_TOKEN_TTL_SECONDS,
	};
	const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
	const signature = createHmac("sha256", IMAGE_TOKEN_SECRET).update(encoded).digest("base64url");
	return `${encoded}.${signature}`;
}

/**
 * 验签并检查过期时间；无效凭证一律返回 null，不区分“格式错/签名错/过期”。
 * @param token - 路径中的引用
 * @param now - 当前时间，测试可注入
 */
export function verifySessionTimelineImageToken(token: string, now: number = Date.now()): SessionTimelineImageToken | null {
	if (token.length === 0 || token.length > 1024) {
		return null;
	}
	const separator = token.indexOf(".");
	if (separator <= 0 || separator !== token.lastIndexOf(".")) {
		return null;
	}
	const encoded = token.slice(0, separator);
	const supplied = token.slice(separator + 1);
	const expected = createHmac("sha256", IMAGE_TOKEN_SECRET).update(encoded).digest();
	let actual: Buffer;
	try {
		actual = Buffer.from(supplied, "base64url");
	} catch {
		return null;
	}
	if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
		return null;
	}
	let payload: unknown;
	try {
		payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
	} catch {
		return null;
	}
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
		return null;
	}
	const record = payload as Record<string, unknown>;
	if (
		typeof record["r"] !== "string" ||
		record["r"].length === 0 ||
		typeof record["h"] !== "string" ||
		!/^[a-f0-9]{64}$/i.test(record["h"]) ||
		typeof record["m"] !== "string" ||
		typeof record["e"] !== "number" ||
		!Number.isSafeInteger(record["e"])
	) {
		return null;
	}
	if (record["e"] < Math.floor(now / 1000)) {
		return null;
	}
	const mimeType = normalizeImageMime(record["m"]);
	if (mimeType === undefined) {
		return null;
	}
	return {
		requestId: record["r"],
		contentHash: record["h"].toLowerCase(),
		mimeType: mimeType,
		expiresAt: record["e"],
	};
}

/**
 * 在请求/响应负载里按摘要找回原始图片。
 *
 * 大多数图片是完整 data URI；Images API 的 `b64_json` 等字段只保存 base64，因此对
 * 这些字段按凭证里的 MIME 补回前缀再比较。只对可能是 base64 的长字符串做哈希，避免
 * 对系统提示、正文等长文本做无意义计算。
 * @param payload - 日志详情负载
 * @param token - 已验签的图片引用
 */
export function findSessionTimelineImageSource(payload: unknown, token: SessionTimelineImageToken): string | undefined {
	const stack: Array<{ readonly value: unknown; readonly key: string }> = [{ value: payload, key: "" }];
	const seen = new Set<object>();
	while (stack.length > 0) {
		const current = stack.pop()!;
		const value = current.value;
		if (typeof value === "string") {
			const trimmed = value.trim();
			if (trimmed.length === 0) {
				continue;
			}
			if (/^data:image\//i.test(trimmed)) {
				if (sessionTimelineImageHash(trimmed) === token.contentHash) {
					return trimmed;
				}
				continue;
			}
			if (BASE64_IMAGE_FIELDS.has(current.key) && isLikelyBase64(trimmed)) {
				const mimeTypes = token.mimeType === "image/jpeg" ? ["image/jpeg", "image/jpg"] : [token.mimeType];
				for (const mimeType of mimeTypes) {
					const candidate = `data:${mimeType};base64,${trimmed}`;
					if (sessionTimelineImageHash(candidate) === token.contentHash) {
						return candidate;
					}
				}
			}
			continue;
		}
		if (value === null || typeof value !== "object" || seen.has(value)) {
			continue;
		}
		seen.add(value);
		if (Array.isArray(value)) {
			for (let index = value.length - 1; index >= 0; index -= 1) {
				stack.push({ value: value[index], key: "" });
			}
			continue;
		}
		for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
			stack.push({ value: child, key: key });
		}
	}
	return undefined;
}

/**
 * 把 data URI 解码成可直接写回 HTTP 的字节；格式不支持时返回 null。
 * @param source - 已定位到的 data URI
 */
export function decodeSessionTimelineImage(source: string): DecodedSessionTimelineImage | null {
	const match = BASE64_IMAGE_DATA_URI.exec(source.trim());
	if (!match) {
		return null;
	}
	const mimeType = normalizeImageMime(match[1]!);
	if (mimeType === undefined) {
		return null;
	}
	const encoded = match[2]!.replace(/\s+/g, "");
	if (encoded.length === 0) {
		return null;
	}
	let bytes: Buffer;
	try {
		bytes = Buffer.from(encoded, "base64");
	} catch {
		return null;
	}
	if (bytes.length === 0) {
		return null;
	}
	return { mimeType: mimeType, bytes: bytes };
}

/**
 * 统一 jpg → jpeg，并拒绝非栅格/非白名单格式。
 * @param value - MIME 字符串
 */
function normalizeImageMime(value: string): string | undefined {
	const normalized = value.trim().toLowerCase();
	if (!RASTER_IMAGE_MIME.test(normalized)) {
		return undefined;
	}
	return normalized === "image/jpg" ? "image/jpeg" : normalized;
}

/**
 * 粗略判断长字符串是否可能是 base64。只看首尾，避免对大正文做完整正则扫描。
 * @param value - 待判断字符串
 */
function isLikelyBase64(value: string): boolean {
	if (value.length < 1024) {
		return false;
	}
	const compact = value.replace(/\s+/g, "");
	if (compact.length < 1024) {
		return false;
	}
	const head = compact.slice(0, 256);
	const tail = compact.slice(-16);
	return /^[A-Za-z0-9+/]+$/.test(head) && /^[A-Za-z0-9+/]*={0,2}$/.test(tail);
}
