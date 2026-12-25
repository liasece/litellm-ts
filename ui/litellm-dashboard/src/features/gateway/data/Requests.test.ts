import { z } from "zod";
import { vi, it, expect, afterEach } from "vitest";
import { endDataSession } from "./SessionScope";
import { requestJson } from "./Requests";
import { resolveUpstreamQuotaStorage } from "../../usage/data/UpstreamQuotaCacheData";
import { createSessionData } from "../../identity/data/SessionData";
import { identityService } from "../../identity/data/IdentityService";
import { HttpApiError } from "../../platform/support/HttpApiErrorSupport";
import { watchLogChannel } from "../../logs/data/LogChannel";

function hold() {
	const queue: Array<{ signal: AbortSignal; finish: (result: unknown, status?: number) => void }> = [];
	vi.stubGlobal(
		"fetch",
		(_url: string, { signal }: { signal: AbortSignal }) =>
			new Promise<Response>((resolve) => {
				queue.push({ signal, finish: (result, status = 200) => resolve(Response.json(result, { status })) });
			}),
	);
	return queue;
}
afterEach(() => {
	endDataSession();
	vi.unstubAllGlobals();
});

it("相同查询按参数共享读取，单个观察者取消不影响其他观察者，末个退出才中止", async () => {
	const tasks = hold(),
		one = new AbortController(),
		two = new AbortController();
	const first = requestJson("/user/list?page=2&role=admin", { signal: one.signal });
	const second = requestJson("/user/list?role=admin&page=2", { signal: two.signal });
	const third = requestJson("/user/list?page=3");
	expect(tasks).toHaveLength(2);
	one.abort();
	await expect(first).rejects.toMatchObject({ name: "AbortError" });
	expect(tasks[0].signal.aborted).toBe(false);
	tasks[1].finish([3]);
	await expect(third).resolves.toEqual([3]);
	two.abort();
	const again = requestJson("/user/list?page=2&role=admin");
	await expect(second).rejects.toMatchObject({ name: "AbortError" });
	expect(tasks[0].signal.aborted).toBe(true);
	tasks[0].finish([0]);
	tasks[2].finish([2]);
	await expect(again).resolves.toEqual([2]);
});
it("写入淘汰写前开始的列表读取，不影响其他资源，失败请求可以重试", async () => {
	const tasks = hold();
	const first = requestJson("/v2/team/list?page=1");
	const other = requestJson("/spend/logs/ui?page=1");
	const save = requestJson("/team/new", { method: "POST" });
	tasks[2].finish({});
	await save;
	await expect(first).rejects.toMatchObject({ name: "AbortError" });
	expect(tasks[1].signal.aborted).toBe(false);
	const fresh = requestJson("/v2/team/list?page=1");
	tasks[0].finish(["obsolete"]);
	tasks[1].finish([]);
	tasks[3].finish({ message: "busy" }, 503);
	await expect(fresh).rejects.toMatchObject({ status: 503 });
	await expect(other).resolves.toEqual([]);
	const retry = requestJson("/v2/team/list?page=1");
	tasks[4].finish(["created"]);
	await expect(retry).resolves.toEqual(["created"]);
});
it("角色收窄、工作节点往返和未授权都清空会话数据及旧响应", async () => {
	const tasks = hold();
	const session = {
		authenticated: true as const,
		user_id: "u",
		user_email: null,
		user_role: "proxy_admin",
		login_method: "local",
		premium_user: false,
		disabled_non_admin_personal_key_creation: false,
		server_root_path: "/",
		can_create_key: true,
		can_modify_keys: true,
	};
	const loadSession = vi.fn().mockResolvedValue(session);
	const service = {
		...identityService,
		loadSession,
		switchWorker: () => true,
		loadConfig: async () => ({
			server_root_path: "/",
			proxy_base_url: null,
			admin_ui_disabled: false,
			workers: ["a", "b"].map((worker_id) => ({ worker_id, url: "https://" + worker_id + ".invalid", name: worker_id })),
		}),
	};
	const auth = createSessionData(service);
	await auth.initialize();
	const previous = resolveUpstreamQuotaStorage();
	previous.setItem("quota", "admin");
	const pending = requestJson("/user/list");
	loadSession.mockResolvedValueOnce({ ...session, user_role: "internal_user" });
	await auth.refreshSession();
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	expect(previous.getItem("quota")).toBeNull();
	expect(resolveUpstreamQuotaStorage().getItem("quota")).toBeNull();
	auth.selectWorker("a");
	const save = requestJson("/team/new", { method: "POST" });
	auth.selectWorker("b");
	auth.selectWorker("a");
	expect(tasks[1].signal.aborted).toBe(true);
	tasks[1].finish({ message: "old" }, 400);
	await expect(save).rejects.toMatchObject({ name: "AbortError" });
	await auth.refreshSession();
	loadSession.mockRejectedValueOnce(new HttpApiError("denied", 403));
	await expect(auth.refreshSession()).rejects.toMatchObject({ status: 403 });
	expect(auth.state.session).toBeNull();
	expect(auth.state.pending).toBe(false);
	auth.dispose();
});
it("同一连接错误和关闭只通知一次，切换会话时主动释放且不重连", () => {
	const closed = vi.fn(),
		close = vi.fn(),
		onFrame = vi.fn();
	class Socket {
		static OPEN = 1;
		readyState = 1;
		close = close;
		onclose?: () => void;
		onerror?: () => void;
		onmessage?: (event: { data: string }) => void;
		constructor() {
			instances.push(this);
		}
	}
	const instances: Socket[] = [];
	vi.stubGlobal("WebSocket", Socket);
	const connect = () => watchLogChannel(new URL("wss://audit.invalid"), { open: vi.fn(), frame: onFrame, close: closed });
	const stop = connect(),
		late = instances[0].onclose;
	instances[0].onerror?.();
	late?.();
	stop();
	expect(closed).toHaveBeenCalledTimes(1);
	connect();
	const frame = instances[1].onmessage;
	endDataSession();
	frame?.({ data: "{}" });
	expect(onFrame).not.toHaveBeenCalled();
	expect(close).toHaveBeenCalledTimes(2);
	expect(closed).toHaveBeenCalledTimes(1);
});

it("响应校验失败不展示后端字段和内容", async () => {
	const tasks = hold();
	const request = requestJson("/privacy/overview", {}, (raw) => z.object({ private_field: z.string() }).parse(raw));
	tasks[0].finish({ private_field: 42 });
	await expect(request).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining("private_field") });
});
