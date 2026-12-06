/**
 * 鉴权缓存写后失效范围的契约测试。
 *
 * 这条规则一旦退回「任何非 GET 都清空」，生产上的鉴权缓存会因为 Dashboard 轮询
 * `/spend/logs/ui/batch` 而持续被清空，每个推理请求都要重做整条鉴权链，所以这里把
 * 两类路径都钉住。
 */
import { shouldInvalidateAuthCacheForWrite } from "./AuthCacheWriteScope";

describe("shouldInvalidateAuthCacheForWrite", () => {
	it("读请求从不触发", () => {
		expect(shouldInvalidateAuthCacheForWrite("GET", "/key/list")).toBe(false);
		expect(shouldInvalidateAuthCacheForWrite("HEAD", "/user/list")).toBe(false);
	});

	it("改动鉴权实体的写请求触发", () => {
		expect(shouldInvalidateAuthCacheForWrite("POST", "/key/delete")).toBe(true);
		expect(shouldInvalidateAuthCacheForWrite("POST", "/user/update")).toBe(true);
		expect(shouldInvalidateAuthCacheForWrite("PATCH", "/team/update")).toBe(true);
		expect(shouldInvalidateAuthCacheForWrite("POST", "/budget/update")).toBe(true);
		expect(shouldInvalidateAuthCacheForWrite("POST", "/internal/user/new")).toBe(true);
		expect(shouldInvalidateAuthCacheForWrite("POST", "/credential/update")).toBe(true);
	});

	it("与鉴权实体无关的写请求不清空缓存", () => {
		// Dashboard 轮询与配置写入是最容易被误伤的三个面。
		expect(shouldInvalidateAuthCacheForWrite("POST", "/spend/logs/ui/batch")).toBe(false);
		expect(shouldInvalidateAuthCacheForWrite("POST", "/config/update")).toBe(false);
		expect(shouldInvalidateAuthCacheForWrite("PATCH", "/update/ui_theme_settings")).toBe(false);
		expect(shouldInvalidateAuthCacheForWrite("POST", "/model/new")).toBe(false);
	});
});
