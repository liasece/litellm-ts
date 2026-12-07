import type { Request } from "express";
import { AudioController } from "./AudioEndpoint";
import * as AuthChecks from "../auth/AuthChecks";
import * as SpendLogBuilder from "../spend/log/SpendLogBuilder";
import * as SpendRequestId from "../spend/log/SpendRequestId";
import * as SpendReservationLedger from "../spend/ledger/SpendReservationLedger";
import * as SpendSettlementWriter from "../spend/ledger/SpendSettlementWriter";
import { attachUpstreamLogContext } from "../router/UpstreamLogContext";

jest.mock("../core/config", () => ({ getConfig: () => ({ generalSettings: {} }) }));

describe("AudioController spend lifecycle", () => {
	const auth = { api_key: "sk-test", user_id: "user-1" } as never;
	const request = {
		auth: auth,
		headers: {},
		body: {},
		method: "POST",
		url: "/v1/audio/speech",
		socket: { remoteAddress: "127.0.0.1" },
	} as unknown as Request;
	const router = {
		completion: jest.fn(),
		getDeployments: () => [
			{
				model_name: "audio-test-group",
				litellm_params: {
					model: "provider/audio-test-model",
					input_cost_per_token: 0.001,
					output_cost_per_token: 0.002,
				},
			},
		],
		getFallbacks: () => ({}),
	};

	beforeEach(() => {
		router.completion.mockReset();
		jest.spyOn(AuthChecks, "runCommonChecks").mockImplementation(() => undefined);
		jest.spyOn(SpendRequestId, "getOrCreateSpendRequestId").mockReturnValue("audio-request-1");
		jest.spyOn(SpendReservationLedger, "buildSpendReservationScopes").mockReturnValue([]);
		jest.spyOn(SpendReservationLedger, "estimateSpendReservation").mockReturnValue(0.01);
		jest.spyOn(SpendReservationLedger, "reserveSpend").mockResolvedValue({
			status: "reserved",
			requestId: "audio-request-1",
			reserved: 0.01,
			actual: null,
		});
		jest.spyOn(SpendSettlementWriter, "trackSpendLog").mockResolvedValue({
			status: "committed",
			requestId: "audio-request-1",
			spend: 0,
		});
		router.completion.mockResolvedValue({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
	});

	afterEach(() => jest.restoreAllMocks());

	it.each([
		["speech", { model: "tts-model", input: "hello", voice: "alloy" }],
		["transcribe", { model: "asr-model", file: "audio" }],
	] as const)("%s 无硬预算时执行上游并记录花费", async (method, body) => {
		const controller = new AudioController(router as never, {} as never);
		await controller[method](body as never, request);

		expect(AuthChecks.runCommonChecks).toHaveBeenCalledWith(auth, body.model);
		expect(SpendReservationLedger.reserveSpend).not.toHaveBeenCalled();
		expect(SpendSettlementWriter.trackSpendLog).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ request_id: "audio-request-1" }),
		);
	});

	it("成功账务携带 Router 结果上的上游日志上下文", async () => {
		const upstreamLogContext = {
			request: { url: "http://provider/v1/audio/speech", method: "POST", headers: {}, body: {} },
			response: { status_code: 200, headers: {} },
		};
		const buildSpy = jest.spyOn(SpendLogBuilder, "buildSpendLogFromRequest");
		router.completion.mockResolvedValueOnce(
			attachUpstreamLogContext({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }, upstreamLogContext),
		);

		await new AudioController(router as never, {} as never).speech({ model: "tts-model", input: "hello", voice: "alloy" }, request);

		expect(buildSpy).toHaveBeenCalledWith(expect.objectContaining({ upstreamLogContext: upstreamLogContext }));
	});

	it("失败账务携带 provider 错误上的上游日志上下文", async () => {
		const upstreamLogContext = {
			request: { url: "http://provider/v1/audio/speech", method: "POST", headers: {}, body: {} },
		};
		const buildSpy = jest.spyOn(SpendLogBuilder, "buildSpendLogFromRequest");
		router.completion.mockRejectedValueOnce(attachUpstreamLogContext(new Error("provider failed"), upstreamLogContext));

		await expect(
			new AudioController(router as never, {} as never).speech({ model: "tts-model", input: "hello", voice: "alloy" }, request),
		).rejects.toThrow("provider failed");
		expect(buildSpy).toHaveBeenCalledWith(expect.objectContaining({ upstreamLogContext: upstreamLogContext }));
	});

	it("provider 成功后的账务错误不会影响响应，也不会写失败日志", async () => {
		const accountingError = new Error("accounting unavailable");
		jest.spyOn(SpendSettlementWriter, "trackSpendLog").mockRejectedValueOnce(accountingError);

		// 结算已异步化：账务写失败由后台队列重试，不再抛给调用方。
		const result = await new AudioController(router as never, {} as never).speech(
			{ model: "tts-model", input: "hello", voice: "alloy" },
			request,
		);

		expect(result).toBeDefined();
		expect(router.completion).toHaveBeenCalledTimes(1);
		expect(SpendSettlementWriter.trackSpendLog).toHaveBeenCalledTimes(1);
		expect(SpendSettlementWriter.trackSpendLog).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: "success" }));
	});

	it("上游失败后原子提交失败日志并释放预留", async () => {
		router.completion.mockRejectedValueOnce(new Error("provider failed"));

		await expect(
			new AudioController(router as never, {} as never).speech({ model: "tts-model", input: "hello", voice: "alloy" }, request),
		).rejects.toThrow("provider failed");
		expect(SpendSettlementWriter.trackSpendLog).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ request_id: "audio-request-1", status: "failure" }),
		);
	});

	it("失败日志提交失败时保留原始 provider 错误", async () => {
		const providerError = new Error("provider failed");
		router.completion.mockRejectedValueOnce(providerError);
		jest.spyOn(SpendSettlementWriter, "trackSpendLog").mockRejectedValueOnce(new Error("accounting unavailable"));

		await expect(
			new AudioController(router as never, {} as never).speech({ model: "tts-model", input: "hello", voice: "alloy" }, request),
		).rejects.toBe(providerError);
		expect(SpendSettlementWriter.trackSpendLog).toHaveBeenCalledTimes(1);
	});

	it("硬预算下无法可靠上界估算时在上游前返回 503", async () => {
		jest.spyOn(SpendReservationLedger, "buildSpendReservationScopes").mockReturnValueOnce([{ kind: "key", id: "sk-test" }]);

		await expect(
			new AudioController(router as never, {} as never).speech({ model: "tts-model", input: "hello", voice: "alloy" }, request),
		).rejects.toMatchObject({ statusCode: 503 });
		expect(SpendReservationLedger.reserveSpend).not.toHaveBeenCalled();
		expect(router.completion).not.toHaveBeenCalled();
	});
});
