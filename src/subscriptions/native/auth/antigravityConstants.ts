/**
 * Antigravity 订阅的 OAuth 与 Cloud Code 常量。
 *
 * 端点、client_id/secret、scope、回调地址与 User-Agent 都对齐 Go 实现
 * `internal/auth/antigravity`（CLIProxyAPI v8.0.57），保证已有账号与
 * 旧运行时可以继续互相读写。
 */

/** Antigravity auth 文件的 `type` 字段。 */
export const ANTIGRAVITY_AUTH_TYPE = "antigravity";

/** Google OAuth 客户端 ID（与 Go 实现一致）。 */
export const ANTIGRAVITY_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";

/** Google OAuth 客户端密钥；桌面客户端类型，并非服务端机密。 */
export const ANTIGRAVITY_CLIENT_SECRET = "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";

/** Go 实现默认的本地回调端口。 */
export const ANTIGRAVITY_CALLBACK_PORT = 51121;

/** OAuth 回调地址；手动粘贴回调 URL 时仍按此值换取 token。 */
export const ANTIGRAVITY_REDIRECT_URI = `http://localhost:${ANTIGRAVITY_CALLBACK_PORT}/oauth-callback`;

/** Google 授权端点。 */
export const ANTIGRAVITY_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";

/** Google token 端点，授权码换取与刷新共用。 */
export const ANTIGRAVITY_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

/** Google 用户信息端点。 */
export const ANTIGRAVITY_USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";

/** Cloud Code（Antigravity 控制面）端点。 */
export const ANTIGRAVITY_CLOUDCODE_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";

/** Cloud Code API 版本段。 */
export const ANTIGRAVITY_API_VERSION = "v1internal";

/**
 * aicode v1alpha 推理端点。
 *
 * 上游把消费级推理迁到 aicode 之后，v1internal 只是过渡协议；账号是否已经迁移由
 * Google 侧决定，所以这里只提供端点，是否使用由账号上的 `endpoint_mode` 决定。
 */
export const ANTIGRAVITY_AICODE_ENDPOINT = "https://aicode.googleapis.com";

/** aicode 推理端点使用的 API 版本段。 */
export const ANTIGRAVITY_AICODE_API_VERSION = "v1alpha";

/** 账号需要的 Google OAuth scope；顺序与 Go 实现一致。 */
export const ANTIGRAVITY_SCOPES: readonly string[] = [
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/aicode",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
];

/**
 * 上报的 Antigravity Hub 客户端版本下限。
 *
 * 真实版本由 `antigravityVersion.ts` 从官方 Hub 更新清单拉取；这里只是拉不到时的
 * 回退值，也是允许上报的最低版本（Cloud Code 会拒绝低于 2.23.0 的客户端访问新模型）。
 */
export const ANTIGRAVITY_FALLBACK_CLIENT_VERSION = "2.37.0";

/**
 * Hub 版本到 changelist 的映射。
 *
 * changelist 属于具体的一次 Hub 构建，不能拿最新版本配旧构建的 CL，所以清单里没有的
 * 版本一律退回「已映射的最高版本 + 它的 CL」。
 */
export const ANTIGRAVITY_HUB_CHANGELISTS: Readonly<Record<string, string>> = {
	"2.23.0": "998057262",
	"2.24.0": "1000335682",
	"2.29.0": "1013060670",
	"2.32.1": "1021296516",
	"2.32.2": "1022991777",
	"2.33.0": "1023160026",
	"2.34.0": "1026637980",
	"2.35.0": "1028447422",
	"2.35.1": "1029194470",
	"2.35.2": "1029311855",
	"2.36.0": "1031268331",
	"2.37.0": "1033035865",
};

/** Hub 自动更新清单地址；清单里只有一个 `version:` 字段。 */
export const ANTIGRAVITY_HUB_MANIFEST_URL =
	"https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml";

/** User-Agent 里上报的平台段。 */
export const ANTIGRAVITY_HUB_PLATFORM = "os_type=darwin; arch=arm64";

/**
 * 回退版本对应的 Hub changelist。
 *
 * 保留这个导出是为了让仍按固定版本拼接 UA 的调用方（以及既有测试）拿到与
 * {@link ANTIGRAVITY_USER_AGENT} 一致的值。
 */
const ANTIGRAVITY_FALLBACK_CHANGELIST = ANTIGRAVITY_HUB_CHANGELISTS[ANTIGRAVITY_FALLBACK_CLIENT_VERSION] ?? "";

/**
 * Antigravity 运行时 User-Agent 的回退值。
 *
 * 实际请求应该用 `antigravityVersion.ts` 的 `currentAntigravityUserAgent()`，它会带上
 * 从 Hub 清单拉到的最新版本；这个常量只在版本尚未刷新时作为初值。
 */
export const ANTIGRAVITY_USER_AGENT = `antigravity/hub/${ANTIGRAVITY_FALLBACK_CLIENT_VERSION} (aidev_client; ${ANTIGRAVITY_HUB_PLATFORM}; cl=${ANTIGRAVITY_FALLBACK_CHANGELIST})`;

/** onboardUser 使用的长 User-Agent（追加 Node 客户端标识）。 */
export const ANTIGRAVITY_ONBOARD_USER_AGENT = `${ANTIGRAVITY_USER_AGENT} google-api-nodejs-client/10.3.0`;

/** onboardUser 请求的 X-Goog-Api-Client。 */
export const ANTIGRAVITY_GOOG_API_CLIENT = "gl-node/22.21.1";

/** loadCodeAssist 的 metadata。 */
export const ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA: Readonly<Record<string, string>> = { ideType: "ANTIGRAVITY" };

/** onboardUser 的轮询次数上限。 */
export const ANTIGRAVITY_ONBOARD_ATTEMPTS = 5;

/** onboardUser 两次轮询之间的等待毫秒数。 */
export const ANTIGRAVITY_ONBOARD_POLL_MS = 2_000;

/**
 * onboardUser 使用的控制面 metadata。
 * @param version - Antigravity 版本
 */
export function antigravityControlPlaneMetadata(version: string): Record<string, string> {
	return { ide_type: "ANTIGRAVITY", ide_version: version, ide_name: "antigravity" };
}
