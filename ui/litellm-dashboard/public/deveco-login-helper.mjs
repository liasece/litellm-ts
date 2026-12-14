#!/usr/bin/env node
/**
 * DevEco Code 登录回调助手（零依赖，Node.js 18+）。
 *
 * 华为登录页只把 tempToken POST 到本机 127.0.0.1:<port>/callback，生产网关不在
 * 用户电脑上，收不到这次回调。这个脚本在用户电脑上临时监听回调，先在本机把
 * tempToken 换成 JWT，再把结果打印成一行 `tempToken=...&siteId=1&code=...`，
 * 用户粘贴回 Dashboard 后由网关校验 JWT 并换取 access token。华为的 tempToken
 * 可能绑定登录时的网络出口，跨机器换取会失败，所以换取必须在本机完成。
 *
 * 脚本不保存凭据；JWT 会打印到终端并交给用户粘贴，用户需要像密码一样保护它。
 *
 * 用法：
 *   node deveco-login-helper.mjs '<Dashboard 显示的登录 URL>' [--port 10101] [--state <state>]
 */

import { createServer } from "node:http";
import { Buffer } from "node:buffer";

const LOGIN_HOST = "cn.devecostudio.huawei.com";
const DEFAULT_PORT = 10101;
const TIMEOUT_MS = 10 * 60 * 1000;
const AUTH_HEADERS = {
	"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"accept-language": "zh-CN",
};

/** 打印用法并退出。 */
function usage() {
	console.error("用法: node deveco-login-helper.mjs '<登录 URL>' [--port 10101] [--state <state>]");
	console.error("登录 URL 就是 Dashboard 登录窗口里显示的那个华为登录地址。");
	process.exit(2);
}

/** 读取命令行参数。 */
function parseArgs(argv) {
	let url;
	let port;
	let state;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--port") {
			port = Number(argv[++index]);
		} else if (arg === "--state") {
			state = argv[++index];
		} else if (arg === "-h" || arg === "--help") {
			usage();
		} else if (url === undefined) {
			url = arg;
		} else {
			usage();
		}
	}
	if (!url) {
		usage();
	}
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		console.error("登录 URL 格式无效。");
		process.exit(2);
	}
	if (parsed.protocol !== "https:" || parsed.hostname !== LOGIN_HOST) {
		console.error(`登录 URL 必须指向 https://${LOGIN_HOST}。`);
		process.exit(2);
	}
	const stateFromUrl = parsed.searchParams.get("code") ?? undefined;
	const effectiveState = state ?? stateFromUrl;
	if (!effectiveState) {
		console.error("登录 URL 里没有 code（state），请从 Dashboard 重新发起登录。");
		process.exit(2);
	}
	const effectivePort = port ?? Number(parsed.searchParams.get("port") ?? DEFAULT_PORT);
	if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
		console.error("端口无效。");
		process.exit(2);
	}
	return { port: effectivePort, state: effectiveState };
}

/** 读取请求体；限制大小，避免本机其他进程灌入超大内容。 */
function readBody(request) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		request.on("data", (chunk) => {
			size += chunk.length;
			if (size > 64 * 1024) {
				reject(new Error("回调内容过大"));
				request.destroy();
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

/** 从查询串与表单体合并出回调参数。 */
function callbackParams(url, body, contentType) {
	const params = new URL(url, "http://127.0.0.1").searchParams;
	if (body) {
		const bodyParams = new URLSearchParams(body);
		if (contentType?.includes("application/x-www-form-urlencoded") || body.includes("=")) {
			for (const [key, value] of bodyParams) {
				if (!params.has(key)) {
					params.set(key, value);
				}
			}
		} else {
			params.set("tempToken", body.trim());
		}
	}
	return params;
}

/** 返回给浏览器的简单页面。 */
function respond(response, status, message) {
	response.writeHead(status, { "content-type": "text/html; charset=utf-8", connection: "close" });
	response.end(
		`<!doctype html><meta charset="utf-8"><title>DevEco Code 登录</title>` +
			`<body style="font-family:system-ui;max-width:42rem;margin:4rem auto;line-height:1.7">` +
			`<h1>DevEco Code 登录</h1><p>${message}</p>` +
			`<p>请回到 LiteLLM Dashboard，把终端里以 <code>tempToken=</code> 开头的那一行粘贴到登录输入框。</p>` +
			`</body>`,
	);
}

/** 在本机把 tempToken 换成 JWT；格式不对或 HTTP 失败时抛出。 */
async function exchangeTempToken(tempToken) {
	const params = new URLSearchParams({
		tempToken: tempToken,
		site: "CN",
		version: "1.0.0",
		appid: "1008",
	});
	const response = await fetch(`https://${LOGIN_HOST}/authrouter/auth/api/temptoken/check?${params.toString()}`, {
		method: "GET",
		headers: AUTH_HEADERS,
		redirect: "manual",
		signal: AbortSignal.timeout(20_000),
	});
	if (response.status !== 200) {
		throw new Error(`华为登录换取 JWT 失败（HTTP ${response.status}）`);
	}
	const jwt = (await response.text()).trim();
	const parts = jwt.split(".");
	if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
		throw new Error("华为登录没有返回有效 JWT");
	}
	return jwt;
}

/** 主流程。 */
async function main() {
	const { port, state } = parseArgs(process.argv.slice(2));
	let finished = false;
	const server = createServer(async (request, response) => {
		try {
			if (request.method === "GET" && request.url?.startsWith("/favicon")) {
				response.writeHead(204).end();
				return;
			}
			const requestUrl = request.url ?? "/";
			if (!requestUrl.startsWith("/callback")) {
				respond(response, 404, "路径不存在。");
				return;
			}
			const body = request.method === "POST" ? await readBody(request) : "";
			const params = callbackParams(requestUrl, body, request.headers["content-type"]);
			if (params.get("quit") === "true" || params.get("access_denied") === "true") {
				respond(response, 400, "登录已取消。");
				console.error("华为登录已取消。");
				server.close();
				process.exit(1);
			}
			if (params.get("code") && params.get("code") !== state) {
				respond(response, 400, "登录回调的 state 与本次登录不匹配。");
				console.error("state 不匹配，忽略这次回调。请从 Dashboard 重新发起登录。");
				return;
			}
			if (params.get("siteId") && params.get("siteId") !== "1") {
				respond(response, 400, "只支持中国大陆站点。");
				console.error("回调站点不是中国大陆站（siteId=" + params.get("siteId") + "）。");
				return;
			}
			const tempToken = (params.get("tempToken") ?? "").split("&")[0]?.trim();
			if (!tempToken) {
				respond(response, 400, "回调里没有 tempToken。");
				console.error("回调里没有 tempToken，请确认运行的是 Dashboard 显示的那条登录命令。");
				return;
			}
			if (finished) {
				respond(response, 202, "已经处理过这次回调，请回到终端复制那一行。");
				return;
			}
			finished = true;
			let outputToken = tempToken;
			let exchanged = false;
			try {
				outputToken = await exchangeTempToken(tempToken);
				exchanged = true;
			} catch (error) {
				console.error(`本机换取 JWT 失败：${error instanceof Error ? error.message : String(error)}`);
				console.error("下面仍然打印原始 tempToken，网关会再尝试换取一次。");
			}
			const output = new URLSearchParams({ tempToken: outputToken, siteId: "1", code: state }).toString();
			respond(response, 200, "登录回调已收到，可以关闭这个页面。");
			console.log("");
			console.log(
				exchanged
					? "登录回调已收到，并已在本机换取 JWT。把下面这一整行粘贴回 LiteLLM Dashboard："
					: "登录回调已收到。把下面这一整行粘贴回 LiteLLM Dashboard：",
			);
			console.log("");
			console.log(output);
			console.log("");
			console.log("这一行是敏感凭据，不要发到聊天、工单或日志里。");
			setTimeout(() => {
				server.close();
				process.exit(0);
			}, 250);
		} catch (error) {
			respond(response, 500, "处理登录回调失败。");
			console.error(error instanceof Error ? error.message : String(error));
		}
	});
	server.on("error", (error) => {
		if (error && error.code === "EADDRINUSE") {
			console.error(
				`端口 ${port} 已被占用。DevEco Code 本身也会监听这个端口，请先退出占用它的程序。` +
					"华为登录页按登录 URL 里的 port 回调，只改 --port 不会改变回调地址。",
			);
		} else {
			console.error(`监听 127.0.0.1:${port} 失败：${error instanceof Error ? error.message : String(error)}`);
		}
		process.exit(1);
	});
	server.listen(port, "127.0.0.1", () => {
		console.error(`正在 127.0.0.1:${port} 等待华为登录回调。`);
		console.error("请打开 Dashboard 里的华为登录页完成登录；如果浏览器没有自动跳转，请手动刷新登录页。");
		console.error("这个窗口需要保持打开，收到回调后会自动退出。");
	});
	const timer = setTimeout(() => {
		if (!finished) {
			console.error("等待登录回调超时（10 分钟），请重新发起登录。");
			server.close();
			process.exit(1);
		}
	}, TIMEOUT_MS);
	timer.unref();
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
