import { ContextWindowExceededError, ContentPolicyViolationError } from "../core/api/RouterErrors";
import { CooldownManager } from "./CooldownManager";

const rejection = 'Provider 返回错误 (400): {"error":{"type":"invalid_request_error","message":"The provider rejected this request."}}';

describe("部署在重复拒绝和并发回写下的恢复", () => {
	let manager: CooldownManager;

	beforeEach(() => {
		jest.useFakeTimers();
		manager = new CooldownManager();
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	function startProbe(): symbol {
		const token = manager.beginProbe("a");
		if (!token) {
			throw new Error("部署应当可以发起探针");
		}
		return token;
	}

	function reject(model = "a", message = rejection): boolean {
		return manager.isCooldownRequired(model, 400, "ProviderUpstreamError", 1, undefined, new Error(message));
	}

	it("其他组回退和面板查询先清理过期记录时，目标仍须验证，超期替换的旧探针无权恢复或延长冷却", () => {
		manager.markFailed("a", 1000, 429);
		manager.markFailed("b", 2000, 503);
		jest.advanceTimersByTime(1000);
		expect(manager.getActiveCooldowns(["a", "b"]).map(([name]) => name)).toEqual(["b"]);
		expect(manager.isRecoveryPending("a")).toBe(true);
		const old = startProbe();
		jest.advanceTimersByTime(30_001);
		expect(manager.isRecoveryPending("a")).toBe(true);
		const current = startProbe();
		expect(manager.completeRecovery("a", old)).toBe(false);
		expect(manager.failRecovery("a", 503, "late error", old)).toBe(0);
		expect(manager.isInCooldown("a")).toBe(false);
		expect(manager.isRecoveryPending("a")).toBe(true);
		expect(manager.completeRecovery("a", current)).toBe(true);
		expect(manager.isRecoveryPending("a")).toBe(false);
	});

	it.each([true, false])("真实失败和探针失败无论谁先返回都保留翻倍退避，真实请求先返回 %s", (realFirst) => {
		manager.markFailed("a", 30_000, 429);
		jest.advanceTimersByTime(30_001);
		expect(manager.isRecoveryPending("a")).toBe(true);
		const token = startProbe();
		const realFailure = () => manager.markFailed("a", 5000, 503);
		const probeFailure = () => manager.failRecovery("a", 429, "unavailable", token);
		if (realFirst) {
			realFailure();
			probeFailure();
		} else {
			probeFailure();
			realFailure();
		}
		manager.recordSuccess("a");
		expect(manager.getRemainingCooldown("a")).toBe(60_000);
		jest.advanceTimersByTime(60_001);
		expect(manager.isRecoveryPending("a")).toBe(true);
		manager.recordSuccess("a");
		expect(manager.completeRecovery("a", token)).toBe(false);
		expect(manager.isRecoveryPending("a")).toBe(true);
		expect(manager.completeRecovery("a", startProbe())).toBe(true);
	});

	it("探针失败不会把上游原有的长退避缩短到五分钟", () => {
		manager.markFailed("a", 900_000, 429);
		jest.advanceTimersByTime(900_001);
		expect(manager.isRecoveryPending("a")).toBe(true);
		manager.failRecovery("a", 429, "still unavailable", startProbe());
		expect(manager.getRemainingCooldown("a")).toBe(900_000);
	});

	it("同一部署在滚动一分钟内连续三次相同拒绝才冷却，短探针成功后复发直接冷却，真实成功才清零", () => {
		expect(reject()).toBe(false);
		jest.advanceTimersByTime(40_000);
		expect(reject()).toBe(false);
		jest.advanceTimersByTime(20_001);
		expect(reject()).toBe(false);
		expect(reject("b")).toBe(false);
		expect(reject()).toBe(true);
		manager.markFailed("a", 90_000, 400, rejection);
		manager.recordSuccess("a");
		jest.advanceTimersByTime(90_001);
		expect(manager.isRecoveryPending("a")).toBe(true);
		expect(manager.completeRecovery("a", startProbe())).toBe(true);
		expect(reject()).toBe(true);
		manager.markFailed("a", 90_000, 400, rejection);
		expect(manager.getRemainingCooldown("a")).toBe(180_000);
		jest.advanceTimersByTime(180_001);
		expect(manager.isRecoveryPending("a")).toBe(true);
		expect(manager.completeRecovery("a", startProbe())).toBe(true);
		manager.recordSuccess("a");
		expect(reject()).toBe(false);
	});

	it("不同请求的错误信封和请求标识不影响对同一部署拒绝原因的判断", () => {
		expect(reject()).toBe(false);
		expect(reject("a", '{"error":{"message":"The provider rejected this request."},"request_id":"xyz"}')).toBe(false);
		expect(reject("a", "The provider rejected this request.")).toBe(true);
	});

	it("不同原因、其他状态和真实成功都会打断连续拒绝", () => {
		expect(reject()).toBe(false);
		expect(reject()).toBe(false);
		expect(reject("a", "another rejection")).toBe(false);
		expect(reject()).toBe(false);
		expect(reject()).toBe(false);
		expect(manager.isCooldownRequired("a", 413, "payload too large")).toBe(false);
		expect(reject()).toBe(false);
		expect(reject()).toBe(false);
		manager.recordSuccess("a");
		expect(reject()).toBe(false);
	});

	it.each([
		new ContextWindowExceededError("too long"),
		new ContentPolicyViolationError("blocked"),
		new Error("Provider 返回错误 (400): context_length_exceeded"),
		new Error('{"error":{"type":"invalid_request_error","message":"request rejected by content policy"}}'),
		new Error("invalid parameter: temperature"),
		new Error("messages[0].content is required"),
		new Error("prompt is too long"),
	])("客户端输入错误重复也不影响部署：$message", (error) => {
		for (let i = 0; i < 4; i++) {
			expect(manager.isCooldownRequired("a", 400, error.name, 1, undefined, error, 0)).toBe(false);
		}
	});
});
