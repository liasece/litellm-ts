import type { Request } from "express";
import * as ActiveRequestStore from "./ledger/ActiveRequestStore";
import * as SpendReservationLedger from "./ledger/SpendReservationLedger";
import { chooseReservationAmount, estimateRouterSpendReservation, estimateRouterSpendReservationUpperBound } from "./SpendReservation";

function deployment(modelName: string, model: string, cost: { input: number; output: number }): Record<string, unknown> {
	return {
		model_name: modelName,
		litellm_params: { model: model },
		model_info: { input_cost_per_token: cost.input, output_cost_per_token: cost.output },
	};
}

function routerOf(deployments: Record<string, unknown>[], fallbacks: Record<string, string[]> = {}): never {
	return {
		getDeployments: () => deployments,
		getFallbacks: () => fallbacks,
	} as never;
}

const BODY: Record<string, unknown> = { prompt: "hello world", max_tokens: 10 };

describe("Spend reservation 估算优化", () => {
	afterEach(() => jest.restoreAllMocks());

	it("相同价格特征的候选只计算一次，结果与逐候选最大值一致", () => {
		const deployments = [
			...Array.from({ length: 20 }, () => deployment("primary", "provider/cheap", { input: 0.01, output: 0.02 })),
			deployment("fallback", "provider/expensive", { input: 0.4, output: 0.5 }),
		];
		const router = routerOf(deployments);
		const expensive = SpendReservationLedger.estimateSpendReservation("provider/expensive", BODY, {
			input_cost_per_token: 0.4,
			output_cost_per_token: 0.5,
		});
		expect(estimateRouterSpendReservation(router, "primary", BODY)).toBe(expensive);
	});

	it("整次估算只做一次请求体度量与分词", () => {
		const measure = jest.spyOn(SpendReservationLedger, "measureReservationPrompt");
		const router = routerOf([
			deployment("primary", "provider/cheap", { input: 0.01, output: 0.02 }),
			deployment("primary-2", "provider/mid", { input: 0.02, output: 0.03 }),
		]);
		estimateRouterSpendReservation(router, "primary", BODY);
		expect(measure).toHaveBeenCalledTimes(1);
		expect(measure.mock.calls[0]?.[1]).toBeUndefined();
	});

	it("按字节的上界不低于精确口径", () => {
		const router = routerOf([deployment("primary", "provider/cheap", { input: 0.01, output: 0.02 })]);
		const exact = estimateRouterSpendReservation(router, "primary", BODY);
		const upperBound = estimateRouterSpendReservationUpperBound(router, "primary", BODY);
		expect(upperBound).toBeGreaterThanOrEqual(exact - 1e-9);
	});

	describe("chooseReservationAmount", () => {
		const router = routerOf([deployment("primary", "provider/cheap", { input: 0.01, output: 0.02 })]);

		it("没有预算守卫时按精确口径预留", () => {
			expect(chooseReservationAmount(router, "primary", BODY, undefined)).toBe(
				estimateRouterSpendReservation(router, "primary", BODY),
			);
		});

		it("余量不足时仍走精确口径", () => {
			const exact = estimateRouterSpendReservation(router, "primary", BODY);
			const chosen = chooseReservationAmount(router, "primary", BODY, { budgeted: true, headroom: exact, exhaustedScope: null });
			expect(chosen).toBe(exact);
		});

		it("没有带上限的预算主体时按字节上界预留，不做精确分词", () => {
			const measure = jest.spyOn(SpendReservationLedger, "measureReservationPrompt");
			const upperBound = estimateRouterSpendReservationUpperBound(router, "primary", BODY);
			measure.mockClear();
			const chosen = chooseReservationAmount(router, "primary", BODY, {
				budgeted: false,
				headroom: null,
				exhaustedScope: null,
			});
			expect(chosen).toBe(upperBound);
			expect(measure).toHaveBeenCalledTimes(1);
			expect(measure.mock.calls[0]?.[1]).toEqual({ skipTokenization: true });
		});

		it("余量远高于上界时跳过精确分词，直接按字节上界预留", () => {
			const measure = jest.spyOn(SpendReservationLedger, "measureReservationPrompt");
			const upperBound = estimateRouterSpendReservationUpperBound(router, "primary", BODY);
			measure.mockClear();
			const chosen = chooseReservationAmount(router, "primary", BODY, {
				budgeted: true,
				headroom: upperBound * 10,
				exhaustedScope: null,
			});
			expect(chosen).toBe(upperBound);
			expect(measure).toHaveBeenCalledTimes(1);
			expect(measure.mock.calls[0]?.[1]).toEqual({ skipTokenization: true });
		});
	});

	it("无预算主体时 reserveEndpointSpend 不估算也不写预留行", async () => {
		const request = {
			headers: {},
			auth: { api_key: "key", budget_snapshots: {} },
			budgetGuard: { budgeted: false, headroom: null, exhaustedScope: null },
		} as unknown as Request;
		const estimate = jest.spyOn(SpendReservationLedger, "estimateSpendReservation");
		const reserve = jest.spyOn(SpendReservationLedger, "reserveSpend");
		const db = {} as never;
		const { reserveEndpointSpend } = await import("./SpendReservation");
		await expect(
			reserveEndpointSpend(
				db,
				routerOf([deployment("primary", "provider/cheap", { input: 0.01, output: 0.02 })]),
				request,
				"primary",
				BODY,
			),
		).resolves.toEqual(expect.objectContaining({ requestId: expect.any(String) }));
		expect(estimate).not.toHaveBeenCalled();
		expect(reserve).not.toHaveBeenCalled();
	});
});

describe("在途登记的等待策略", () => {
	afterEach(() => jest.restoreAllMocks());

	/**
	 * 构造一个具备在途登记能力的 Drizzle 替身。
	 * @returns 只满足能力探测的假数据库
	 */
	function trackableDb(): never {
		return { transaction: jest.fn(), select: jest.fn(), insert: jest.fn(), delete: jest.fn(), update: jest.fn() } as never;
	}

	/**
	 * 构造无预算主体的请求，让 reserveEndpointSpend 只走登记分支。
	 * @param headers - 请求头
	 * @returns 请求替身
	 */
	function plainRequest(headers: Record<string, string> = {}): Request {
		return {
			headers,
			auth: { api_key: "key", budget_snapshots: {} },
			budgetGuard: { budgeted: false, headroom: null, exhaustedScope: null },
		} as unknown as Request;
	}

	const router = routerOf([deployment("primary", "provider/cheap", { input: 0.01, output: 0.02 })]);

	it("服务端自生成 request_id 时不等待登记落库", async () => {
		// 登记只服务 Dashboard 的进行中列表；让它永不落地，请求也必须照常返回。
		jest.spyOn(ActiveRequestStore, "registerActiveRequest").mockReturnValue(new Promise<never>(() => undefined));
		const { reserveEndpointSpend } = await import("./SpendReservation");
		const reservation = await reserveEndpointSpend(trackableDb(), router, plainRequest(), "primary", BODY);
		expect(reservation?.requestId).toEqual(expect.any(String));
		expect(reservation?.registration).toBeInstanceOf(Promise);
	});

	it("客户端自带 request_id 时登记失败仍然拒绝请求", async () => {
		// 客户端指定 id 意味着幂等判重，重复提交必须在打到上游之前挡住。
		const { ApiError } = await import("../core/api/ApiError");
		jest.spyOn(ActiveRequestStore, "registerActiveRequest").mockRejectedValue(ApiError.conflict("重复的 request_id: dup"));
		const { reserveEndpointSpend } = await import("./SpendReservation");
		await expect(reserveEndpointSpend(trackableDb(), router, plainRequest({ "x-request-id": "dup" }), "primary", BODY)).rejects.toThrow(
			"重复的 request_id",
		);
	});

	it("供预算估算的还原正文不替换客户端在途快照", async () => {
		const register = jest.spyOn(ActiveRequestStore, "registerActiveRequest").mockResolvedValue({});
		const { reserveEndpointSpend } = await import("./SpendReservation");
		const logRequestBody = { messages: [{ role: "user", content: "reference" }] };
		await reserveEndpointSpend(
			trackableDb(),
			router,
			plainRequest({ "x-request-id": "snapshot" }),
			"primary",
			{ messages: [{ role: "user", content: "restored output" }] },
			{ logRequestBody },
		);
		expect(register).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ requestBody: logRequestBody }));
	});

	it("客户端自带 request_id 时只等登记行，正文推迟补写", async () => {
		// 正文是纯展示数据，没必要跟着幂等判重一起等：登记只插行，正文走补写队列。
		const calls: { deferBody?: boolean }[] = [];
		jest.spyOn(ActiveRequestStore, "registerActiveRequest").mockImplementation(async (_db, input) => {
			calls.push({ deferBody: input.deferBody });
			return { pendingBody: { body: { messages: [] } } };
		});
		const { reserveEndpointSpend } = await import("./SpendReservation");
		const reservation = await reserveEndpointSpend(trackableDb(), router, plainRequest({ "x-request-id": "dup" }), "primary", BODY);
		expect(calls).toEqual([{ deferBody: true }]);
		expect(reservation?.requestId).toEqual(expect.any(String));
	});

	it("服务端自生成 request_id 时正文随登记一起异步落库", async () => {
		// 这条路径本来就不等登记：正文没有必要再拆成两次写。
		const calls: { deferBody?: boolean }[] = [];
		jest.spyOn(ActiveRequestStore, "registerActiveRequest").mockImplementation(async (_db, input) => {
			calls.push({ deferBody: input.deferBody });
			return {};
		});
		const { reserveEndpointSpend } = await import("./SpendReservation");
		await reserveEndpointSpend(trackableDb(), router, plainRequest(), "primary", BODY);
		await new Promise((resolve) => setImmediate(resolve));
		// 前面的用例可能还有挂起的登记，这里只关心这条路径传下去的值。
		expect(calls.length).toBeGreaterThan(0);
		expect(calls.every((call) => call.deferBody === false)).toBe(true);
	});

	it("终结动作等登记落地后才执行", async () => {
		// 顺序颠倒会让删除变成空操作，在「进行中」列表留下 15 分钟的幽灵行。
		const order: string[] = [];
		let releaseRegistration: () => void = () => undefined;
		const registration = new Promise<void>((resolve) => {
			releaseRegistration = resolve;
		}).then(() => {
			order.push("registered");
		});
		const { createEndpointSpendLifecycle } = await import("./SpendReservation");
		const lifecycle = createEndpointSpendLifecycle({ requestId: "r1", registration: registration });
		const finalized = lifecycle.finalize(async () => {
			order.push("finalized");
		});
		await Promise.resolve();
		expect(order).toEqual([]);
		releaseRegistration();
		await finalized;
		expect(order).toEqual(["registered", "finalized"]);
	});
});
