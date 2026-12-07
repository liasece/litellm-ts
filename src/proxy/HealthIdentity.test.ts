import { processIdentity } from "./HealthEndpoint";

/**
 * /healthz 的版本契约。
 *
 * 部署后最先要回答「现在跑的是哪个构建」：版本必须来自启动配置而不是只在 npm 脚本里
 * 存在的变量，提交号必须由构建时注入而不是运行时算路径。没有注入提交号时如实返回
 * null，不能编一个值。
 */
describe("processIdentity", () => {
	const saved = { ...process.env };

	afterEach(() => {
		process.env = { ...saved };
	});

	it("优先使用构建注入的版本与提交号", () => {
		process.env["LITELLM_VERSION"] = "1.2.3";
		process.env["LITELLM_COMMIT"] = "abc123";
		expect(processIdentity()).toMatchObject({ version: "1.2.3", commit: "abc123" });
	});

	it("没有注入时回退到 npm 版本，提交号为 null", () => {
		delete process.env["LITELLM_VERSION"];
		delete process.env["LITELLM_COMMIT"];
		process.env["npm_package_version"] = "0.0.1";
		expect(processIdentity()).toMatchObject({ version: "0.0.1", commit: null });
	});

	it("版本完全未知时返回 unknown，并且 uptime 与启动时刻自洽", () => {
		delete process.env["LITELLM_VERSION"];
		delete process.env["npm_package_version"];
		const identity = processIdentity();
		expect(identity.version).toBe("unknown");
		expect(identity.uptimeSeconds).toBeGreaterThanOrEqual(0);
		expect(Date.now() - Date.parse(identity.startedAt)).toBeGreaterThanOrEqual((identity.uptimeSeconds - 1) * 1000);
	});
});
