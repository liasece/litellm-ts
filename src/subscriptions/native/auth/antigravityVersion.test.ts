/**
 * Antigravity 客户端版本解析测试。
 *
 * 这些用例守住三条业务约束：版本不能低于下限、changelist 必须和版本配套、拉不到清单时
 * 请求路径不能自己去打外部请求。
 */

import { ANTIGRAVITY_FALLBACK_CLIENT_VERSION, ANTIGRAVITY_HUB_CHANGELISTS } from "./antigravityConstants";
import {
	antigravityUserAgent,
	currentAntigravityClientIdentity,
	ensureAntigravityClientIdentity,
	parseAntigravityHubManifestVersion,
	resetAntigravityClientIdentityForTests,
	resolveAntigravityClientIdentity,
	startAntigravityClientIdentityRefresh,
} from "./antigravityVersion";

beforeEach(() => {
	resetAntigravityClientIdentityForTests();
});

describe("parseAntigravityHubManifestVersion", () => {
	it("从更新清单里取出版本号", () => {
		expect(parseAntigravityHubManifestVersion("version: 2.38.0\nfiles:\n  - url: x\n")).toBe("2.38.0");
		expect(parseAntigravityHubManifestVersion('version: "2.38.0"\n')).toBe("2.38.0");
	});

	it("没有合法版本时返回 undefined", () => {
		expect(parseAntigravityHubManifestVersion("files:\n  - url: x\n")).toBeUndefined();
		expect(parseAntigravityHubManifestVersion("version: latest\n")).toBeUndefined();
	});
});

describe("resolveAntigravityClientIdentity", () => {
	// 映射表是上游构建的发布快照：版本与 changelist 成对出现，Google 发布新构建后在这里补一行
	// 就能让它自动生效，不需要改代码逻辑。所以今天能从清单里上报出来的版本是表内不低于下限的
	// 最高版本，其余情况一律收敛回它。
	it("清单里的已知版本用配套的 changelist", () => {
		expect(resolveAntigravityClientIdentity("2.37.0")).toEqual({ version: "2.37.0", changelist: "1033035865" });
	});

	it("未记录的新版本退回已映射的最高版本，避免新版本配旧 CL", () => {
		const highest = Object.keys(ANTIGRAVITY_HUB_CHANGELISTS).sort((left, right) => {
			const a = left.split(".").map(Number);
			const b = right.split(".").map(Number);
			return (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0) || (a[2] ?? 0) - (b[2] ?? 0);
		});
		const top = highest[highest.length - 1] ?? ANTIGRAVITY_FALLBACK_CLIENT_VERSION;
		expect(resolveAntigravityClientIdentity("9.9.9")).toEqual({
			version: top,
			changelist: ANTIGRAVITY_HUB_CHANGELISTS[top],
		});
	});

	it("低于下限的版本按回退版本上报", () => {
		expect(resolveAntigravityClientIdentity("2.1.0").version).toBe(ANTIGRAVITY_FALLBACK_CLIENT_VERSION);
		expect(resolveAntigravityClientIdentity("garbage").version).toBe(ANTIGRAVITY_FALLBACK_CLIENT_VERSION);
	});
});

describe("antigravityUserAgent", () => {
	it("按官方格式拼接版本、平台与 changelist", () => {
		expect(antigravityUserAgent({ version: "2.37.0", changelist: "1033035865" })).toBe(
			"antigravity/hub/2.37.0 (aidev_client; os_type=darwin; arch=arm64; cl=1033035865)",
		);
	});

	it("没有 changelist 时不拼空的 cl 段", () => {
		expect(antigravityUserAgent({ version: "2.37.0", changelist: "" })).toBe(
			"antigravity/hub/2.37.0 (aidev_client; os_type=darwin; arch=arm64)",
		);
	});
});

describe("版本刷新", () => {
	it("未启动刷新前，请求路径不会自己访问清单地址", () => {
		const calls: string[] = [];
		const fetchImpl: typeof fetch = async (input) => {
			calls.push(String(input));
			return new Response("version: 2.38.0\n", { status: 200 });
		};

		ensureAntigravityClientIdentity(fetchImpl);

		expect(calls).toEqual([]);
		expect(currentAntigravityClientIdentity().version).toBe(ANTIGRAVITY_FALLBACK_CLIENT_VERSION);
	});

	it("启动时拉一次清单，之后缓存有效期内不再重复拉取", async () => {
		let calls = 0;
		const fetchImpl: typeof fetch = async () => {
			calls += 1;
			return new Response("version: 2.37.0\n", { status: 200 });
		};

		await startAntigravityClientIdentityRefresh(fetchImpl);
		ensureAntigravityClientIdentity(fetchImpl);
		await Promise.resolve();

		expect(calls).toBe(1);
		expect(currentAntigravityClientIdentity().changelist).toBe("1033035865");
	});

	it("清单拉取失败时保留回退版本", async () => {
		const fetchImpl: typeof fetch = async () => new Response("", { status: 503 });

		await startAntigravityClientIdentityRefresh(fetchImpl);

		expect(currentAntigravityClientIdentity().version).toBe(ANTIGRAVITY_FALLBACK_CLIENT_VERSION);
	});
});
