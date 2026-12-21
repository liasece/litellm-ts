import { FifoConcurrencyGate } from "./ConcurrencyGate";
import { runWithRequestRoutingContext, setRequestConcurrencyReporter } from "./RequestRoutingContext";

describe("FIFO concurrency gate", () => {
	it("serves waiters in arrival order and never lets a newcomer jump the queue", async () => {
		const gate = new FifoConcurrencyGate(new Map());
		const order: number[] = [];
		const first = await gate.acquire("deployment:a", 1);
		order.push(1);
		const second = gate.acquire("deployment:a", 1).then((release) => {
			order.push(2);
			return release;
		});
		const third = gate.acquire("deployment:a", 1).then((release) => {
			order.push(3);
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(order).toEqual([1]);
		expect(gate.activeCount("deployment:a")).toBe(1);

		first();
		const secondRelease = await second;
		expect(order).toEqual([1, 2]);
		third.then(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(order).toEqual([1, 2]);
		secondRelease();
		const thirdRelease = await third;
		expect(order).toEqual([1, 2, 3]);
		thirdRelease();
		expect(gate.activeCount("deployment:a")).toBe(0);
	});

	it("counts unlimited acquisitions without blocking and keeps resources independent", async () => {
		const gate = new FifoConcurrencyGate(new Map());
		const a1 = await gate.acquire("alias:a", undefined);
		const a2 = await gate.acquire("alias:a", undefined);
		const b = await gate.acquire("alias:b", 1);
		expect(gate.activeCount("alias:a")).toBe(2);
		expect(gate.activeCount("alias:b")).toBe(1);
		a1();
		a1();
		expect(gate.activeCount("alias:a")).toBe(1);
		a2();
		b();
		expect(gate.activeCount("alias:a")).toBe(0);
	});

	it("reports queued then in_progress to the request-scoped journal reporter", async () => {
		await runWithRequestRoutingContext("", async () => {
			const states: string[] = [];
			setRequestConcurrencyReporter(async (state) => {
				states.push(state);
			});
			const gate = new FifoConcurrencyGate(new Map());
			const first = await gate.acquire("deployment:a", 1);
			const second = gate.acquire("deployment:a", 1);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(states).toEqual(["queued"]);
			first();
			const releaseSecond = await second;
			expect(states).toEqual(["queued", "in_progress"]);
			releaseSecond();
		});
	});

	it("applies raised, lowered, and cleared limits to requests already waiting", async () => {
		const gate = new FifoConcurrencyGate(new Map());
		const first = await gate.acquire("deployment:a", 1);
		let secondGranted = false;
		let thirdGranted = false;
		const second = gate.acquire("deployment:a", 1).then((release) => {
			secondGranted = true;
			return release;
		});
		const third = gate.acquire("deployment:a", 1).then((release) => {
			thirdGranted = true;
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect([secondGranted, thirdGranted]).toEqual([false, false]);

		gate.setLimit("deployment:a", 2);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondGranted).toBe(true);
		expect(thirdGranted).toBe(false);
		expect(gate.activeCount("deployment:a")).toBe(2);

		gate.setLimit("deployment:a", 1);
		const secondRelease = await second;
		secondRelease();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(thirdGranted).toBe(false);
		// 释放一个后仍有一个在途，低于新上限 1 之前第三个不会出队；再释放才轮到他。
		first();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(thirdGranted).toBe(true);
		const thirdRelease = await third;
		thirdRelease();
		expect(gate.activeCount("deployment:a")).toBe(0);
	});

	it("does not let an old request snapshot overwrite the latest limit", async () => {
		const gate = new FifoConcurrencyGate(new Map());
		gate.setLimit("deployment:a", 3);
		const first = await gate.acquire("deployment:a", 1);
		const second = await gate.acquire("deployment:a", 1);
		let thirdGranted = false;
		const third = gate.acquire("deployment:a", 1).then((release) => {
			thirdGranted = true;
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(thirdGranted).toBe(true);
		const thirdRelease = await third;
		first();
		second();
		thirdRelease();
	});

	it("clearing a limit wakes all queued requests in FIFO order", async () => {
		const gate = new FifoConcurrencyGate(new Map());
		const first = await gate.acquire("alias:a", 1);
		const order: number[] = [];
		const second = gate.acquire("alias:a", 1).then((release) => {
			order.push(2);
			return release;
		});
		const third = gate.acquire("alias:a", 1).then((release) => {
			order.push(3);
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		gate.setLimit("alias:a", null);
		const secondRelease = await second;
		const thirdRelease = await third;
		expect(order).toEqual([2, 3]);
		expect(gate.activeCount("alias:a")).toBe(3);
		first();
		secondRelease();
		thirdRelease();
	});

	it("reports the waiter's in_progress state in the waiter's own request scope when another request releases", async () => {
		await runWithRequestRoutingContext("", async () => {
			const releasingStates: string[] = [];
			setRequestConcurrencyReporter(async (state) => {
				releasingStates.push(state);
			});
			const gate = new FifoConcurrencyGate(new Map());
			const first = await gate.acquire("deployment:a", 1);
			const waitingStates: string[] = [];
			const waiting = runWithRequestRoutingContext("", async () => {
				setRequestConcurrencyReporter(async (state) => {
					waitingStates.push(state);
				});
				return await gate.acquire("deployment:a", 1);
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(waitingStates).toEqual(["queued"]);
			first();
			const releaseWaiting = await waiting;
			expect(waitingStates).toEqual(["queued", "in_progress"]);
			expect(releasingStates).toEqual([]);
			releaseWaiting();
		});
	});
});
