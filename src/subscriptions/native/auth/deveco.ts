/**
 * DevEco Code（华为）订阅账号的登录与刷新。
 *
 * 上游登录分两步：浏览器完成华为账号登录后，登录页把 `tempToken` POST 到本机
 * 回调地址；`tempToken` 换取 30 天有效的 JWT，JWT 再换取 30 分钟有效的 access
 * token。JWT 是长期凭据，刷新时不需要 refresh token，只要带着同一个 JWT 再请求
 * 一次 `jwToken/check`（`refresh: true`）。
 *
 * 生产网关不在用户电脑上，浏览器的 `127.0.0.1` 回调到不了服务器，因此这里不监听
 * 端口：登录会话把华为登录页 URL 交给用户，用户在本机运行登录助手接住 POST，并在
 * 本机用 tempToken 换取 JWT。tempToken 可能绑定登录时的网络出口，跨机器换取会失
 * 败，所以这一步不能放到网关。助手把 JWT 放进 `tempToken=...&siteId=1&code=...`
 * 交给用户粘贴回来，网关再用 JWT 校验账号并换 access token。
 */

import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "../../../core/api/ApiError";
import type { SubscriptionAccountStore } from "../accountStore";
import type { SubscriptionAccount, SubscriptionAuthHandler, SubscriptionLoginSession, SubscriptionSource } from "../types";
import {
	SUBSCRIPTION_FILE_LOCK_TIMEOUT_MS,
	SUBSCRIPTION_REFRESH_LEAD_MS,
	credentialExpiryMs,
	errorMessage,
	formatRfc3339,
	mergeWriteAccountFile,
	readStringField,
} from "./accountFile";
import { parseJwtPayload } from "./http";
import { singleFlight } from "./inflight";
import { LoginSessionRegistry } from "./loginSession";

/** 图形控制台基址。 */
export const DEVECO_AUTH_BASE = "https://cn.devecostudio.huawei.com";

/** 登录页使用的应用 ID；DevEco Code 固定 1008。 */
const DEVECO_APP_ID = "1008";

/** 登录页回调端口；DevEco Code 自己优先使用 10101。 */
export const DEVECO_LOGIN_PORT = 10_101;

/** access token 固定有效期（毫秒）；华为不在响应里返回 expires_in。 */
const DEVECO_ACCESS_TOKEN_TTL_MS = 30 * 60 * 1000;

/** 登录会话 TTL；覆盖用户打开页面、运行助手并粘贴回调的时间。 */
const DEVECO_LOGIN_SESSION_TTL_MS = 10 * 60 * 1000;

/** 同时保留的登录会话上限。 */
const DEVECO_MAX_LOGIN_SESSIONS = 32;

/** 单次鉴权 HTTP 超时。 */
const DEVECO_AUTH_HTTP_TIMEOUT_MS = 30_000;

/**
 * 登录请求的浏览器头。
 *
 * 华为的登录接口对默认 undici UA 会走不同的风控分支；这里按 DevEco Code 自己的
 * 登录客户端声明，减少把正常登录判成异常的概率。
 */
const DEVECO_AUTH_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"accept-language": "zh-CN",
});

/** 鉴权处理器依赖。 */
export interface DevecoAuthDependencies {
	/** 账号仓库。 */
	readonly accounts: SubscriptionAccountStore;
	/** 可注入的 fetch；测试使用。 */
	readonly fetch?: typeof fetch;
	/** 当前时间（毫秒）；测试注入。 */
	readonly now?: () => number;
	/** 登录会话 TTL（毫秒）。 */
	readonly loginSessionTtlMs?: number;
	/** 同时保留的登录会话上限。 */
	readonly maxLoginSessions?: number;
}

/** 登录会话私有状态。 */
interface DevecoLoginPayload {
	/** 登录页回传的 state。 */
	readonly state: string;
}

/** 用户粘贴的回调内容。 */
interface DevecoCallbackInput {
	/** 登录页签发的一次性 tempToken。 */
	readonly tempToken: string;
	/** 站点 ID；大陆站是 1。 */
	readonly siteId?: string;
	/** 登录页回传的 state。 */
	readonly code?: string;
	/** 用户取消登录时存在。 */
	readonly quit?: string;
}

/** jwToken/check 的用户信息。 */
interface DevecoUserInfo {
	/** 30 分钟有效的 access token。 */
	readonly accessToken: string;
	/** 国家代码；DevEco Code 只服务 CN。 */
	readonly nationalCode?: string;
	/** 是否完成实名认证。 */
	readonly realName: boolean;
}

/** 一次 JWT 校验的结果。 */
interface DevecoTokenResult {
	/** access token。 */
	readonly accessToken: string;
	/** 用户信息。 */
	readonly userInfo: DevecoUserInfo;
}

/** 账号身份。 */
interface DevecoIdentity {
	/** 华为账号 ID。 */
	readonly userId?: string;
	/** 华为账号名，通常是手机号或邮箱。 */
	readonly userName?: string;
}

/**
 * 构造 DevEco Code 鉴权处理器。
 * @param dependencies - 账号仓库与可注入依赖
 */
export function createDevecoAuth(dependencies: DevecoAuthDependencies): SubscriptionAuthHandler {
	return new DevecoAuthHandler(dependencies);
}

/**
 * 构造华为登录页 URL。
 * @param state - CSRF state
 */
export function buildDevecoLoginUrl(state: string): string {
	const params = new URLSearchParams();
	params.set("port", String(DEVECO_LOGIN_PORT));
	params.set("appid", DEVECO_APP_ID);
	params.set("code", state);
	return `${DEVECO_AUTH_BASE}/console/DevEcoIDE/apply?${params.toString()}`;
}

/**
 * 解析用户粘贴的回调内容。
 *
 * 接受登录助手打印的 `tempToken=...&siteId=1&code=...`、完整回调 URL、JSON，
 * 也接受裸 tempToken。裸值没有 state 可校验，但用户已经通过管理员会话发起登录，
 * 这里不再额外要求。
 * @param input - 用户输入
 * @throws {ApiError} 输入为空、格式无效或用户取消时抛出
 */
export function parseDevecoCallbackInput(input: string): DevecoCallbackInput {
	const trimmed = input.trim();
	if (trimmed.length === 0) {
		throw ApiError.badRequest("请粘贴登录助手打印的 tempToken 回调内容");
	}
	let params: URLSearchParams | undefined;
	if (trimmed.startsWith("{")) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed) as unknown;
		} catch {
			throw ApiError.badRequest("登录回调不是合法 JSON");
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw ApiError.badRequest("登录回调不是 JSON 对象");
		}
		const record = parsed as Record<string, unknown>;
		return callbackFromValues(record["tempToken"], record["siteId"], record["code"], record["quit"]);
	}
	if (/^https?:\/\//i.test(trimmed)) {
		try {
			params = new URL(trimmed).searchParams;
		} catch {
			throw ApiError.badRequest("登录回调 URL 格式无效");
		}
	} else {
		const queryLine = callbackQueryLine(trimmed);
		if (queryLine !== undefined) {
			const query = queryLine.startsWith("?") ? queryLine.slice(1) : queryLine;
			params = new URLSearchParams(query.includes("?") ? query.slice(query.indexOf("?") + 1) : query);
		}
	}
	if (params) {
		return callbackFromValues(
			params.get("tempToken") ?? undefined,
			params.get("siteId") ?? undefined,
			params.get("code") ?? undefined,
			params.get("quit") ?? undefined,
		);
	}
	return { tempToken: callbackTokenValue(trimmed) };
}

/**
 * 从用户粘贴的内容里找出回调键值行。
 *
 * 登录助手会先打印一行提示，再打印 `tempToken=...`，最后打印一行安全提醒。用户
 * 常常直接全选终端输出，所以不能只按整个输入解析：要找出带 `tempToken=` 的那一
 * 行。只有看起来像回调键值对时才返回内容，裸 JWT 仍然走 `callbackTokenValue`。
 * @param input - 已 trim 的输入
 */
function callbackQueryLine(input: string): string | undefined {
	const tokenLine = input
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => /(?:^|[?&])tempToken=/.test(line));
	if (tokenLine !== undefined) {
		const index = tokenLine.indexOf("tempToken=");
		return tokenLine.slice(index);
	}
	const index = input.indexOf("tempToken=");
	if (index >= 0) {
		return input.slice(index);
	}
	if (input.startsWith("?") || /(?:^|[&?])(siteId|code|quit)=/.test(input)) {
		return input;
	}
	return undefined;
}

/**
 * 从键值对构造回调输入。
 * @param tempToken - tempToken 原值
 * @param siteId - 站点
 * @param code - state
 * @param quit - 取消标记
 * @throws {ApiError} 没有 tempToken 且不是取消回调时抛出
 */
function callbackFromValues(tempToken: unknown, siteId: unknown, code: unknown, quit: unknown): DevecoCallbackInput {
	const token = typeof tempToken === "string" ? callbackTokenValue(tempToken) : "";
	const site = typeof siteId === "string" && siteId.trim().length > 0 ? siteId.trim() : undefined;
	const state = typeof code === "string" && code.trim().length > 0 ? code.trim() : undefined;
	const cancel = typeof quit === "string" && quit.trim().length > 0 ? quit.trim() : undefined;
	const result: DevecoCallbackInput = {
		tempToken: token,
		...(site ? { siteId: site } : {}),
		...(state ? { code: state } : {}),
		...(cancel ? { quit: cancel } : {}),
	};
	if (cancel === undefined && token.length === 0) {
		throw ApiError.badRequest("登录回调缺少 tempToken");
	}
	return result;
}

/**
 * tempToken 可能带 `&siteId=...` 后缀；官方登录服务只取第一段。
 * @param value - 原始值
 * @throws {ApiError} tempToken 为空或含控制字符时抛出
 */
function callbackTokenValue(value: string): string {
	const token = value.split("&", 1)[0]?.trim() ?? "";
	if (token.length === 0) {
		throw ApiError.badRequest("登录回调缺少 tempToken");
	}
	if (token.length > 4_096 || containsControlCharacter(token)) {
		throw ApiError.badRequest("登录回调里的 tempToken 格式无效");
	}
	return token;
}

/**
 * 判断字符串里是否有会把请求头/日志弄坏的控制字符。
 * @param value - 待检查文本
 */
function containsControlCharacter(value: string): boolean {
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		if (code <= 0x1f || code === 0x7f) {
			return true;
		}
	}
	return false;
}

/**
 * 判断凭证是否属于华为 JWT；粘贴登录助手输出时不会走到这里，但用户也可能直接
 * 贴 JWT。
 * @param value - 输入
 */
export function isDevecoJwt(value: string): boolean {
	const parts = value.trim().split(".");
	return parts.length === 3 && parts.every((part) => part.length > 0);
}

/** DevEco Code 鉴权处理器。 */
class DevecoAuthHandler implements SubscriptionAuthHandler {
	readonly source: SubscriptionSource = "deveco";
	private readonly _accounts: SubscriptionAccountStore;
	private readonly _inflight = new Map<string, Promise<void>>();
	private readonly _fetch?: typeof fetch;
	private readonly _now: () => number;
	private readonly _sessions: LoginSessionRegistry<DevecoLoginPayload>;

	constructor(dependencies: DevecoAuthDependencies) {
		this._accounts = dependencies.accounts;
		this._fetch = dependencies.fetch;
		this._now = dependencies.now ?? (() => Date.now());
		this._sessions = new LoginSessionRegistry<DevecoLoginPayload>({
			ttlMs: dependencies.loginSessionTtlMs ?? DEVECO_LOGIN_SESSION_TTL_MS,
			maxEntries: dependencies.maxLoginSessions ?? DEVECO_MAX_LOGIN_SESSIONS,
			now: this._now,
		});
	}

	/**
	 * 返回可用 access token；临近过期时用 JWT 换新。
	 * @param account - 选中账号
	 */
	async ensureCredential(account: SubscriptionAccount): Promise<string> {
		const accessToken = readStringField(account.raw, "access_token");
		if (!accessToken) {
			throw ApiError.unavailable("DevEco Code 账号缺少 access token，请重新登录");
		}
		const expiresAt = account.expiresAt ?? credentialExpiryMs(account.raw);
		if (expiresAt === undefined || expiresAt - this._now() > SUBSCRIPTION_REFRESH_LEAD_MS) {
			return accessToken;
		}
		await this._refreshLocked(account, true);
		const updated = await this._accounts.readRaw(account.key);
		const next = readStringField(updated, "access_token");
		if (!next) {
			throw ApiError.unavailable("DevEco Code 账号刷新后仍缺少 access token，请重新登录");
		}
		return next;
	}

	/**
	 * 强制刷新并原子写回账号。
	 * @param account - 选中账号
	 */
	async refresh(account: SubscriptionAccount): Promise<void> {
		await this._refreshLocked(account, false);
	}

	/**
	 * 启动登录会话。
	 *
	 * 输出里的 `{origin}` 由 Dashboard 替换成当前页面地址；直接调用 API 的人需要
	 * 自己把网关地址填进去。
	 */
	async startLogin(): Promise<SubscriptionLoginSession> {
		const state = randomBytes(24).toString("base64url");
		const url = buildDevecoLoginUrl(state);
		const record = this._sessions.create(
			{ state: state },
			{
				url: url,
				output: [
					"DevEco Code 的登录页只把回调 POST 到本机 127.0.0.1，网关不在你的电脑上，所以要在本机接住这次回调。",
					"第一步：先在这台电脑上用 DevEco Code 登录一次并同意它的产品协议；账号必须是大陆实名认证的华为账号。",
					"第二步：在这台电脑的终端运行下面的命令（需要 Node.js 18 或更高版本）：",
					`curl -fsSL {origin}/ui/deveco-login-helper.mjs | node - '${url}'`,
					"第三步：按终端提示在浏览器完成华为账号登录；终端会打印一行以 tempToken= 开头的文本。",
					"第四步：把终端打印的那一行完整粘贴到下面的输入框。",
				],
				prompt: "粘贴登录助手打印的 tempToken 回调内容：",
			},
		);
		return record.session;
	}

	/**
	 * 查询登录状态；手动回调在提交前始终为 pending。
	 * @param id - 会话 ID
	 */
	async pollLogin(id: string): Promise<SubscriptionLoginSession> {
		const record = this._sessions.find(id);
		if (!record) {
			throw ApiError.notFound("登录会话不存在或已过期，请重新开始");
		}
		return record.session;
	}

	/**
	 * 提交回调内容，换取 JWT 与 access token 并保存账号。
	 * @param id - 会话 ID
	 * @param input - 回调内容
	 */
	async submitLoginInput(id: string, input: string): Promise<SubscriptionLoginSession> {
		const record = this._sessions.find(id);
		if (!record) {
			throw ApiError.notFound("登录会话不存在或已过期，请重新开始");
		}
		if (record.session.state !== "pending") {
			return record.session;
		}
		let parsed: DevecoCallbackInput;
		try {
			parsed = parseDevecoCallbackInput(input);
			validateCallback(parsed, record.payload.state);
		} catch (error) {
			return this._fail(record, errorMessage(error));
		}
		try {
			const jwt = isDevecoJwt(parsed.tempToken) ? parsed.tempToken : await this._exchangeTempToken(parsed.tempToken);
			const token = await this._checkJwt(jwt, false);
			const identity = devecoIdentity(jwt);
			const key = devecoAccountKey(identity, jwt);
			await this._persistLogin(key, jwt, token, identity);
			const label = identity.userName ? `Signed in as ${identity.userName}.` : "Signed in with HUAWEI ID.";
			return this._sessions.update(id, {
				state: "success",
				output: ["DevEco Code authentication successful.", label],
			}).session;
		} catch (error) {
			return this._fail(record, errorMessage(error));
		}
	}

	/**
	 * 丢弃登录会话。
	 * @param id - 会话 ID
	 */
	async cancelLogin(id: string): Promise<void> {
		this._sessions.remove(id);
	}

	/**
	 * 把会话标记为失败并返回快照。
	 * @param record - 会话记录
	 * @param message - 失败原因
	 */
	private _fail(record: { readonly session: SubscriptionLoginSession }, message: string): SubscriptionLoginSession {
		try {
			return this._sessions.update(record.session.id, {
				state: "error",
				output: record.session.output,
				error: message,
			}).session;
		} catch {
			return { id: record.session.id, state: "error", output: record.session.output, error: message };
		}
	}

	/**
	 * 在文件锁内重读账号并刷新；`skipIfFresh` 用于并发请求去重。
	 * @param account - 选中账号
	 * @param skipIfFresh - 其他调用已经刷新出可用 token 时跳过网络请求
	 */
	private async _refreshLocked(account: SubscriptionAccount, skipIfFresh: boolean): Promise<void> {
		await singleFlight(this._inflight, `${account.key}:${skipIfFresh ? "fresh" : "force"}`, async () => {
			await this._refreshSerialized(account, skipIfFresh);
		});
	}

	/**
	 * 文件锁内实际刷新。
	 * @param account - 选中账号
	 * @param skipIfFresh - 已有新 token 时跳过
	 */
	private async _refreshSerialized(account: SubscriptionAccount, skipIfFresh: boolean): Promise<void> {
		const snapshotAccessToken = readStringField(account.raw, "access_token");
		await this._accounts.withAccountLock(account.key, SUBSCRIPTION_FILE_LOCK_TIMEOUT_MS, async () => {
			const raw = await this._accounts.readRaw(account.key);
			const currentAccessToken = readStringField(raw, "access_token");
			if (skipIfFresh && currentAccessToken && currentAccessToken !== snapshotAccessToken) {
				const currentExpiry = credentialExpiryMs(raw);
				if (currentExpiry === undefined || currentExpiry - this._now() > SUBSCRIPTION_REFRESH_LEAD_MS) {
					return;
				}
			}
			await this._postRefresh(account.key, raw);
		});
	}

	/**
	 * 用 JWT 换 access token 并写回。
	 * @param fileName - 账号键
	 * @param raw - 刚重读的账号 JSON
	 */
	private async _postRefresh(fileName: string, raw: Record<string, unknown>): Promise<void> {
		const jwt = readStringField(raw, "jwt_token");
		if (!jwt) {
			throw ApiError.unavailable("DevEco Code 账号缺少 JWT，请重新登录");
		}
		const token = await this._checkJwt(jwt, true);
		const nowMs = this._now();
		const merged: Record<string, unknown> = {
			...raw,
			type: "deveco",
			access_token: token.accessToken,
			jwt_token: jwt,
			expired: formatRfc3339(nowMs + DEVECO_ACCESS_TOKEN_TTL_MS),
			last_refresh: formatRfc3339(nowMs),
		};
		if (token.userInfo.nationalCode) {
			merged["national_code"] = token.userInfo.nationalCode;
		}
		await this._accounts.writeRaw(fileName, merged);
	}

	/**
	 * tempToken 换 JWT。
	 * @param tempToken - 登录页签发的一次性 token
	 */
	private async _exchangeTempToken(tempToken: string): Promise<string> {
		const params = new URLSearchParams({
			tempToken: tempToken,
			site: "CN",
			version: "1.0.0",
			appid: DEVECO_APP_ID,
		});
		const response = await this._request(`${DEVECO_AUTH_BASE}/authrouter/auth/api/temptoken/check?${params.toString()}`, {
			method: "GET",
			redirect: "manual",
			headers: DEVECO_AUTH_HEADERS,
		});
		if (response.status === 401 || response.status === 403) {
			throw ApiError.unavailable("华为登录已失效，请重新登录");
		}
		if (!response.ok) {
			throw ApiError.unavailable(`华为登录换取 JWT 失败（HTTP ${response.status}）`);
		}
		const jwt = (await response.text()).trim();
		if (!isDevecoJwt(jwt)) {
			throw ApiError.unavailable("华为登录没有返回有效 JWT，请重新登录");
		}
		return jwt;
	}

	/**
	 * JWT 换 access token 并校验账号资格。
	 * @param jwt - 华为 JWT
	 * @param refresh - true 时要求华为重新查询实名状态
	 */
	private async _checkJwt(jwt: string, refresh: boolean): Promise<DevecoTokenResult> {
		const first = await this._request(`${DEVECO_AUTH_BASE}/authrouter/auth/api/jwToken/check`, {
			method: "GET",
			redirect: "manual",
			headers: {
				...DEVECO_AUTH_HEADERS,
				jwtToken: jwt,
				refresh: refresh ? "true" : "false",
			},
		});
		if (first.status === 401 || first.status === 403) {
			throw ApiError.unavailable("华为登录已被拒绝，请重新登录");
		}
		if (!first.ok) {
			throw ApiError.unavailable(`华为登录校验失败（HTTP ${first.status}）`);
		}
		let parsed: unknown;
		try {
			parsed = (await first.json()) as unknown;
		} catch {
			throw ApiError.unavailable("华为登录校验没有返回 JSON");
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw ApiError.unavailable("华为登录校验返回了意外结构");
		}
		const record = parsed as Record<string, unknown>;
		const user = record["userInfo"];
		if (record["status"] !== true || user === null || typeof user !== "object" || Array.isArray(user)) {
			throw ApiError.unavailable("华为登录已失效，请重新登录");
		}
		const info = user as Record<string, unknown>;
		const accessToken = typeof info["accessToken"] === "string" ? info["accessToken"].trim() : "";
		if (accessToken.length === 0) {
			throw ApiError.unavailable("华为登录没有返回 access token，请重新登录");
		}
		const nationalCode = typeof info["nationalCode"] === "string" ? info["nationalCode"].trim().toUpperCase() : "";
		if (nationalCode !== "CN") {
			throw ApiError.unavailable("DevEco Code 只服务中国大陆华为账号，请重新登录");
		}
		const realName = String(info["realName"]) === "true";
		if (!realName) {
			if (!refresh) {
				return await this._checkJwt(jwt, true);
			}
			throw ApiError.badRequest("这个华为账号还没有完成实名认证，请先在华为账号中心完成认证后再登录");
		}
		return {
			accessToken: accessToken,
			userInfo: { accessToken: accessToken, nationalCode: nationalCode || "CN", realName: true },
		};
	}

	/**
	 * 保存登录结果；同一华为账号复用同一账号键并保留未知字段。
	 * @param key - 账号键
	 * @param jwt - 华为 JWT
	 * @param token - access token 结果
	 * @param identity - 账号身份
	 */
	private async _persistLogin(key: string, jwt: string, token: DevecoTokenResult, identity: DevecoIdentity): Promise<void> {
		const nowMs = this._now();
		const record: Record<string, unknown> = {
			type: "deveco",
			access_token: token.accessToken,
			jwt_token: jwt,
			expired: formatRfc3339(nowMs + DEVECO_ACCESS_TOKEN_TTL_MS),
			last_refresh: formatRfc3339(nowMs),
			national_code: "CN",
			real_name: true,
			site_id: "1",
		};
		if (identity.userId) {
			record["user_id"] = identity.userId;
		}
		if (identity.userName) {
			record["user_name"] = identity.userName;
			if (identity.userName.includes("@")) {
				record["email"] = identity.userName;
			}
		}
		await mergeWriteAccountFile(this._accounts, key, record);
	}

	/**
	 * 发起一次鉴权请求。
	 * @param url - 端点地址
	 * @param init - fetch 参数
	 */
	private async _request(url: string, init: RequestInit): Promise<Response> {
		const fetchImpl = this._fetch ?? fetch;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), DEVECO_AUTH_HTTP_TIMEOUT_MS);
		try {
			return await fetchImpl(url, { ...init, signal: controller.signal });
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw ApiError.unavailable(`华为登录请求失败：${reason}`);
		} finally {
			clearTimeout(timer);
		}
	}
}

/**
 * 校验回调里的 state 与站点。
 * @param parsed - 已解析回调
 * @param expectedState - 登录会话的 state
 * @throws {ApiError} 取消、state 不匹配或非大陆站时抛出
 */
function validateCallback(parsed: DevecoCallbackInput, expectedState: string): void {
	if (parsed.quit === "true" || parsed.quit === "access_denied") {
		throw ApiError.badRequest("华为登录已取消");
	}
	if (parsed.code !== undefined && parsed.code !== expectedState) {
		throw ApiError.badRequest("登录回调的 state 与登录会话不匹配，请重新登录");
	}
	if (parsed.siteId !== undefined && parsed.siteId !== "1") {
		throw ApiError.badRequest("DevEco Code 只支持中国大陆站点");
	}
}

/**
 * 从 JWT 读取账号身份；JWT 未签名校验，只用于展示与账号键。
 * @param jwt - 华为 JWT
 */
function devecoIdentity(jwt: string): DevecoIdentity {
	const claims = parseJwtPayload(jwt) ?? {};
	const userIdRaw = claims["userId"];
	const userId = typeof userIdRaw === "string" || typeof userIdRaw === "number" ? String(userIdRaw).trim() : "";
	const userName = typeof claims["userName"] === "string" ? claims["userName"].trim() : "";
	return {
		...(userId ? { userId: userId } : {}),
		...(userName ? { userName: userName } : {}),
	};
}

/**
 * 生成稳定账号键；没有身份字段时用 JWT 摘要兜底。
 * @param identity - 账号身份
 * @param jwt - 华为 JWT
 */
function devecoAccountKey(identity: DevecoIdentity, jwt: string): string {
	const seed = identity.userId ?? identity.userName;
	if (seed) {
		const safe = seed.replace(/[^A-Za-z0-9._@-]/g, "_");
		// 账号仓库只接受带 .json 后缀的单段文件名；先留出前缀和后缀的长度。
		return `deveco-${safe.slice(0, 188)}.json`;
	}
	return `deveco-${createHash("sha256").update(jwt).digest("hex").slice(0, 32)}.json`;
}
