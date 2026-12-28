import { liteLLM_ActiveRequests } from "../db/schema/activeRequests";
import * as blockStorage from "./SpendLogBlocks";
import { appendModelResolutionTrace, appendRoutingTrace, createModelResolutionTraceCollector } from "../router/ModelResolutionTrace";
import {
	publishModelResolutionTrace,
	recordUpstreamExchange,
	recordUpstreamIdentity,
	runWithUpstreamExchangeScope,
} from "../router/UpstreamExchange";
import type { UpstreamLogContext } from "../types/upstreamLog";
import { buildActiveRequestRoutingPatch, buildActiveRequestUpstreamPatch, createActiveRequestJournal } from "./ActiveRequestJournal";
import { noteAppliedFeature, runWithAppliedFeatures, snapshotAppliedFeatures as snapshotForTest } from "../router/AppliedFeatures";

jest.mock("./log/SpendLogPrivacy", () => {
	const actual = jest.requireActual("./log/SpendLogPrivacy");
	return {
		...actual,
		shouldStoreUpstreamLogsInSpendLogs: jest.fn(async () => true),
	};
});

/** 记录每次 update().set() 的载荷与块插入，忽略 where 细节。 */
function createUpdateCapture() {
	const updates: Record<string, unknown>[] = [];
	const blocks: { blockId: string; payload: unknown }[] = [];
	const db = {
		update: jest.fn(() => ({
			set: jest.fn((values: Record<string, unknown>) => {
				updates.push(values);
				return { where: jest.fn(() => Promise.resolve()) };
			}),
		})),
		select: jest.fn(() => ({
			from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })),
		})),
		insert: jest.fn(() => ({
			values: jest.fn((values: unknown) => {
				blocks.push(...(values as { blockId: string; payload: unknown }[]));
				return { onConflictDoNothing: jest.fn(() => Promise.resolve()) };
			}),
		})),
	};
	return { db: db, updates: updates, blocks: blocks };
}

/** 取出 SQL 表达式里的字面量文本（drizzle 把内联参数放在 queryChunks 里）。 */
function collectSqlText(value: unknown): string {
	const texts: string[] = [];
	const collect = (node: unknown): void => {
		if (typeof node === "string") {
			texts.push(node);
			return;
		}
		if (!node || typeof node !== "object") {
			return;
		}
		const record = node as { value?: unknown; queryChunks?: unknown[] };
		if (Array.isArray(record.value)) {
			for (const entry of record.value) {
				if (typeof entry === "string") {
					texts.push(entry);
				}
			}
		}
		if (Array.isArray(record.queryChunks)) {
			for (const chunk of record.queryChunks) {
				collect(chunk);
			}
		}
	};
	collect(value);
	return texts.join("");
}

function upstreamContext(overrides: Partial<UpstreamLogContext> = {}): UpstreamLogContext {
	return {
		spendInfo: {
			customLlmProvider: "openai",
			apiBase: "https://api.example.com/v1",
			modelId: "deployment-1",
			deploymentModel: "openai/gpt-4o",
		},
		request: {
			url: "https://api.example.com/v1/chat/completions",
			method: "POST",
			headers: { authorization: "Bearer upstream-secret" },
			body: { model: "gpt-4o", messages: [] },
		},
		...overrides,
	};
}

describe("Active request journal", () => {
	it.each([false, true])("同一次上游请求收到响应时，仅在图片改变后重新编码，变更=%s", async (changed) => {
		const capture = createUpdateCapture();
		const encode = jest.spyOn(blockStorage, "encodeActiveRequestPayload");
		const image = { type: "input_image", image_url: "data:image/png;base64," + "a".repeat(40000) };
		const body = { input: [{ type: "function_call_output", output: [image] }] };
		const request = { ...upstreamContext().request, body };
		try {
			await runWithUpstreamExchangeScope(async () => {
				const journal = createActiveRequestJournal(capture.db as never, "req-image", "public-model");
				journal.observeUpstream();
				recordUpstreamExchange(upstreamContext({ request }));
				await journal.flush();
				if (changed) image.image_url = image.image_url.replace(/a$/, "b");
				recordUpstreamExchange(upstreamContext({ request, response: { status_code: 200, headers: {} } }));
				await journal.flush();
			});
			expect(encode.mock.calls.filter(([patch]) => Object.hasOwn(patch as object, "upstream_request"))).toHaveLength(changed ? 2 : 1);
			const update = collectSqlText(capture.updates[1]?.["proxy_server_request"]);
			expect(update).toContain("upstream_response");
			expect(update).toContain(blockStorage.spendLogBlockId(body.input[0]));
			expect(update).not.toContain("data:image");
		} finally {
			encode.mockRestore();
		}
	});

	it("persists the settled routing and upstream exchange of the first real dispatch", async () => {
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-1", "public-model");
			expect(journal.observeUpstream()).toBe(true);
			recordUpstreamExchange(upstreamContext());
			await journal.flush();
		});

		expect(capture.updates).toHaveLength(1);
		expect(capture.updates[0]).toMatchObject({
			custom_llm_provider: "openai",
			api_base: "https://api.example.com/v1",
			model_id: "deployment-1",
			model: "openai/gpt-4o",
		});
		expect(Object.keys(capture.updates[0] ?? {})).toEqual(expect.arrayContaining(["proxy_server_request", "updated_at"]));
		expect(capture.updates[0]).toHaveProperty("metadata");
	});

	it("records the account that actually serves the in-flight request", async () => {
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-account", "public-model");
			journal.observeUpstream();
			recordUpstreamIdentity({
				keyHash: "hash-1",
				account: { kind: "subscription", id: "account-1", provider: "codex" },
			});
			recordUpstreamExchange(upstreamContext());
			await journal.flush();
		});

		expect(capture.updates).toHaveLength(1);
		expect(capture.updates[0]).toMatchObject({
			upstream_account_kind: "subscription",
			upstream_account_id: "account-1",
			upstream_account_provider: "codex",
		});
	});

	it("moves the in-flight attribution to the account used after a switch", async () => {
		const capture = createUpdateCapture();
		// 换号重试往往只有 credential 变了：URL、模型和状态码都相同，账号必须自己触发补写。
		const exchange = upstreamContext({
			response: { status_code: 200, headers: { "content-type": "application/json" }, body: { id: "cmpl-1" } },
		});
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-switch", "public-model");
			journal.observeUpstream();
			recordUpstreamIdentity({
				keyHash: "hash-1",
				account: { kind: "subscription", id: "account-1", provider: "codex" },
			});
			recordUpstreamExchange(exchange);
			await journal.flush();
			recordUpstreamIdentity({
				keyHash: "hash-2",
				account: { kind: "subscription", id: "account-2", provider: "codex" },
			});
			recordUpstreamExchange(exchange);
			await journal.flush();
		});

		expect(capture.updates).toHaveLength(2);
		expect(capture.updates[1]).toMatchObject({ upstream_account_id: "account-2" });
	});

	it("shows the executed deployment model on the in-progress row instead of the requested alias", async () => {
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-alias", "minimax-latest-anthropic");
			journal.observeUpstream();
			recordUpstreamExchange(
				upstreamContext({
					spendInfo: {
						customLlmProvider: "commandcode",
						apiBase: "https://api.example.com/v1/messages",
						modelId: "deployment-1",
						deploymentModel: "deepseek/deepseek-v4.1-flash",
					},
				}),
			);
			await journal.flush();
		});

		expect(capture.updates[0]).toMatchObject({ model: "deepseek/deepseek-v4.1-flash" });
	});

	it("keeps the in-progress row small when upstream logging is disabled", async () => {
		const spendPrivacy = jest.requireMock("./log/SpendLogPrivacy") as {
			shouldStoreUpstreamLogsInSpendLogs: jest.Mock;
		};
		spendPrivacy.shouldStoreUpstreamLogsInSpendLogs.mockResolvedValueOnce(false);
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-2", "public-model");
			journal.observeUpstream();
			recordUpstreamExchange(upstreamContext());
			await journal.flush();
		});

		expect(capture.updates).toHaveLength(1);
		expect(capture.updates[0]).not.toHaveProperty("proxy_server_request");
		// 详细上游请求不落库时，进行中行仍要显示实际执行模型。
		expect(capture.updates[0]).toMatchObject({ custom_llm_provider: "openai", model: "openai/gpt-4o" });
	});

	it("stores the upstream body as block references so in-flight rows stay narrow", async () => {
		const capture = createUpdateCapture();
		const longText = "U".repeat(20_000);
		const upstreamBody = {
			model: "gpt-4o",
			messages: [
				{ role: "user", content: longText },
				{ role: "assistant", content: "上游回复" },
			],
		};
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-ref", "public-model");
			journal.observeUpstream();
			recordUpstreamExchange(
				upstreamContext({
					request: {
						url: "https://api.example.com/v1/chat/completions",
						method: "POST",
						headers: { authorization: "Bearer upstream-secret" },
						body: upstreamBody,
					},
				}),
			);
			await journal.flush();
		});

		expect(capture.blocks).toHaveLength(2);
		const updateText = collectSqlText(capture.updates[0]?.["proxy_server_request"]);
		// 20 KB 的正文不再进入 UPDATE 文本：行里只合并引用 id。
		expect(updateText).not.toContain("UUUUUUUUUU");
		expect(updateText).toContain("_litellm_ref_messages");
	});

	it("补写被推迟的请求正文时同样按内容寻址落块", async () => {
		// 正文从登记路径推迟到补写队列后，写入形态必须与登记时一致：
		// 行里只合并引用 id，正文落在块表，否则在途行又会退回整包正文。
		const capture = createUpdateCapture();
		const longText = "B".repeat(20_000);
		const body = {
			model: "gpt-4o",
			messages: [
				{ role: "user", content: longText },
				{ role: "assistant", content: "回复" },
			],
		};
		const journal = createActiveRequestJournal(capture.db as never, "req-body", "public-model");
		journal.attachBody({ body: body });
		await journal.flush();

		expect(capture.blocks).toHaveLength(2);
		expect(capture.updates).toHaveLength(1);
		const updateText = collectSqlText(capture.updates[0]?.["proxy_server_request"]);
		expect(updateText).not.toContain("BBBBBBBBBB");
		expect(updateText).toContain("_litellm_ref_messages");
	});

	it("writes each routing progress once and never repeats an identical exchange", async () => {
		const capture = createUpdateCapture();
		const context = upstreamContext({
			response: { status_code: 200, headers: { "content-type": "application/json" }, body: { id: "cmpl-1" } },
		});
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-3", "public-model");
			journal.observeUpstream();
			recordUpstreamExchange(context);
			recordUpstreamExchange(context);
			await journal.flush();
			// 同一记录不重复补写，新的上游需要更新。
			recordUpstreamExchange(
				upstreamContext({ request: { ...context.request, url: "https://backup.example.com/v1/chat/completions" } }),
			);
			await journal.flush();
		});

		expect(capture.updates).toHaveLength(2);
	});

	it("records the first chunk time once, keeping the earliest observation", async () => {
		const capture = createUpdateCapture();
		const journal = createActiveRequestJournal(capture.db as never, "req-4", "public-model");
		journal.markCompletionStart(new Date("2026-11-05T00:00:01.000Z"));
		journal.markCompletionStart(new Date("2026-11-05T00:00:05.000Z"));
		await journal.flush();

		expect(capture.updates).toHaveLength(1);
		expect(Object.keys(capture.updates[0] ?? {})).toEqual(expect.arrayContaining(["completion_start_time", "updated_at"]));
	});

	it("stays silent outside a request scope and swallows write failures", async () => {
		const failing = {
			update: jest.fn(() => ({
				set: jest.fn(() => ({ where: jest.fn(() => Promise.reject(new Error("db down"))) })),
			})),
		};
		const journal = createActiveRequestJournal(failing as never, "req-5", "public-model");
		expect(journal.observeUpstream()).toBe(false);
		journal.markCompletionStart(new Date("2026-11-05T00:00:01.000Z"));
		await expect(journal.flush()).resolves.toBeUndefined();
	});

	it("shapes the upstream patch with sanitized headers and the observed response", () => {
		const patch = buildActiveRequestUpstreamPatch(
			upstreamContext({
				response: { status_code: 200, headers: { "set-cookie": "secret" }, body: { id: "cmpl-1" } },
			}),
		);
		const request = patch["upstream_request"] as Record<string, unknown>;
		expect(request["url"]).toBe("https://api.example.com/v1/chat/completions");
		expect(request["body"]).toMatchObject({ model: "gpt-4o" });
		expect((patch["upstream_response"] as Record<string, unknown>)["status_code"]).toBe(200);
	});

	it("shapes the routing patch from the live trace collector", () => {
		const trace = createModelResolutionTraceCollector();
		trace.entries.push({
			fallback_index: 0,
			input_model: "alias-model",
			resolved_model: "real-model",
			resolution_path: ["alias-model", "real-model"],
		});
		trace.fallbackModels.push("alias-model");
		const patch = buildActiveRequestRoutingPatch(trace);
		expect(patch["model_resolution_chain"]).toEqual([
			{
				fallback_index: 0,
				input_model: "alias-model",
				resolved_model: "real-model",
				resolution_path: ["alias-model", "real-model"],
			},
		]);
		expect(patch["fallback_models"]).toEqual(["alias-model"]);
	});

	it("carries the feature marks into the in-flight row, including derived fallback", () => {
		const trace = createModelResolutionTraceCollector();
		trace.routingTrace.push({
			fallback_index: 1,
			from_model: "primary",
			to_model: "backup",
			to_resolved_model: "backup-model",
			resolution_path: ["backup", "backup-model"],
			routing_type: "general_fallback",
			reason: "rate_limit",
			error_information: {
				error_type: "RateLimitError",
				error_code: 429,
				error_message: "RPM exhausted",
				provider: "openai",
				model: "gpt-4o",
			},
		} as never);
		const patch = runWithAppliedFeatures(() => {
			noteAppliedFeature({ id: "privacy", count: 2, detail: "EMAIL×2" });
			return buildActiveRequestRoutingPatch(trace, snapshotForTest());
		});
		expect(patch["applied_features"]).toEqual([
			{ id: "privacy", detail: "EMAIL×2", count: 2 },
			{ id: "fallback", detail: "primary → backup-model", count: 1 },
		]);
	});

	it("omits the feature key when nothing was applied", () => {
		const trace = createModelResolutionTraceCollector();
		expect(buildActiveRequestRoutingPatch(trace, [])["applied_features"]).toBeUndefined();
	});

	it("publishes the request trace for the journal to read", async () => {
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const trace = createModelResolutionTraceCollector();
			trace.entries.push({
				fallback_index: 0,
				input_model: "alias-model",
				resolved_model: "real-model",
				resolution_path: ["alias-model", "real-model"],
			});
			trace.fallbackModels.push("alias-model");
			publishModelResolutionTrace(trace);
			const journal = createActiveRequestJournal(capture.db as never, "req-6", "public-model");
			journal.observeUpstream();
			recordUpstreamExchange(upstreamContext());
			await journal.flush();
		});

		expect(capture.updates[0]).toHaveProperty("metadata");
	});

	it("advances the in-flight model on alias resolution alone, before any upstream exchange", async () => {
		// 生产现象的回归：进行中的行久久停留在客户端请求的别名上。
		// 修复前补写只由 recordUpstreamExchange 触发，而 alias 展开发生在发出请求之前，
		// 于是整段「已解析、还没收到上游响应」的时间里，行里一直是 `cheap` 这个别名。
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-alias-only", "cheap");
			journal.observeUpstream();
			const trace = createModelResolutionTraceCollector();
			trace.entries.push({
				fallback_index: 0,
				input_model: "cheap",
				resolved_model: "subq-savant-1.4-free",
				resolution_path: ["cheap", "free", "subq-savant-1.4-free"],
			});
			trace.fallbackModels.push("cheap");
			publishModelResolutionTrace(trace);
			await journal.flush();
		});

		expect(capture.updates).toHaveLength(1);
		expect(capture.updates[0]).toMatchObject({ model: "subq-savant-1.4-free" });
		// 只有执行模型名是确定的：provider / api_base / model_id 没有事实可写，
		// 不能借路由补写把它们抹成空串。
		expect(Object.keys(capture.updates[0] ?? {})).not.toEqual(expect.arrayContaining(["custom_llm_provider", "api_base", "model_id"]));
		expect(capture.updates[0]).toHaveProperty("metadata");
	});

	it("records the resolved model group in metadata for the in-flight row readers", async () => {
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-resolved-metadata", "cheap");
			journal.observeUpstream();
			const trace = createModelResolutionTraceCollector();
			trace.entries.push({
				fallback_index: 0,
				input_model: "cheap",
				resolved_model: "subq-savant-1.4-free",
				resolution_path: ["cheap", "free", "subq-savant-1.4-free"],
			});
			trace.fallbackModels.push("cheap");
			publishModelResolutionTrace(trace);
			await journal.flush();
		});

		// 在途行没有 resolved_model_group 列：列表读取方与 reapExpired 都按 metadata 取值，
		// 缺了它，进行中显示解析后的名字，回收时又退回别名，同一个请求前后不一致。
		const metadataText = collectSqlText(capture.updates[0]?.["metadata"]);
		expect(metadataText).toContain("resolved_model_group");
		expect(metadataText).toContain("subq-savant-1.4-free");
	});

	it("writes each resolution step once, and repeated publication of the same trace changes nothing", async () => {
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-dedupe", "cheap");
			journal.observeUpstream();
			const trace = createModelResolutionTraceCollector();
			trace.entries.push({
				fallback_index: 0,
				input_model: "cheap",
				resolved_model: "subq-savant-1.4-free",
				resolution_path: ["cheap", "free", "subq-savant-1.4-free"],
			});
			trace.fallbackModels.push("cheap");
			publishModelResolutionTrace(trace);
			publishModelResolutionTrace(trace);
			await journal.flush();
		});

		expect(capture.updates).toHaveLength(1);
	});

	it("moves the in-flight model to the fallback target when routing changes without an exchange", async () => {
		const capture = createUpdateCapture();
		await runWithUpstreamExchangeScope(async () => {
			const journal = createActiveRequestJournal(capture.db as never, "req-fallback", "cheap");
			journal.observeUpstream();
			const trace = createModelResolutionTraceCollector();
			trace.entries.push({
				fallback_index: 0,
				input_model: "cheap",
				resolved_model: "subq-savant-1.4-free",
				resolution_path: ["cheap", "free", "subq-savant-1.4-free"],
			});
			publishModelResolutionTrace(trace);
			// 首个候选无可用部署：fallback 决策在发请求之前就发生，最终 settlement 会把
			// attempted_retries 记成 1，在途行必须同步前进到同一个目标。
			appendModelResolutionTrace(trace, 1, {
				inputModel: "deepseek-v4-flash",
				resolvedModel: "commandcode/deepseek-v4.1-flash",
				resolutionPath: ["deepseek-v4-flash", "commandcode/deepseek-v4.1-flash"],
			});
			appendRoutingTrace(trace, {
				fromModel: "cheap",
				toResolution: {
					inputModel: "deepseek-v4-flash",
					resolvedModel: "commandcode/deepseek-v4.1-flash",
					resolutionPath: ["deepseek-v4-flash", "commandcode/deepseek-v4.1-flash"],
				},
				routingType: "general_fallback",
				reason: "no_available_deployment",
				error: new Error("no deployment"),
			});
			publishModelResolutionTrace(trace);
			await journal.flush();
		});

		expect(capture.updates.length).toBeGreaterThanOrEqual(2);
		expect(capture.updates.at(-1)).toMatchObject({ model: "commandcode/deepseek-v4.1-flash" });
	});
});

it("并发在途补写共享历史块的判存和写入，提交前不能发布任何引用", async () => {
	const capture = createUpdateCapture();
	let release!: () => void;
	let started!: () => void;
	const inserted = new Promise<void>((resolve) => {
		started = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	capture.db.insert.mockImplementationOnce(() => ({
		values: jest.fn((_values: unknown) => ({
			onConflictDoNothing: jest.fn(async () => {
				started();
				await gate;
			}),
		})),
	}));
	const journals = Array.from({ length: 6 }, (_, idx) => createActiveRequestJournal(capture.db as never, "cold-" + idx, "model"));
	const writes = journals.map(async (journal) => {
		journal.attachBody({ body: { messages: [{ role: "user", content: "shared cold startup ".repeat(200) }] } });
		await journal.flush();
	});
	await inserted;
	try {
		expect(capture.db.select).toHaveBeenCalledTimes(1);
		expect(capture.db.insert).toHaveBeenCalledTimes(1);
		expect(capture.updates).toHaveLength(0);
	} finally {
		release();
	}
	await Promise.all(writes);
	expect(capture.updates).toHaveLength(6);
});

it("共享内容块写失败时本轮回退内联，下一轮可重试且不会引用失败的块", async () => {
	const capture = createUpdateCapture();
	capture.db.insert.mockImplementationOnce(() => ({
		values: jest.fn((_values: unknown) => ({
			onConflictDoNothing: jest.fn(async (): Promise<void> => {
				throw new Error("fixture transaction failed");
			}),
		})),
	}));
	const send = async (id: string) => {
		const journal = createActiveRequestJournal(capture.db as never, id, "model");
		journal.attachBody({ body: { messages: [{ role: "user", content: "retry shared block ".repeat(200) }] } });
		await journal.flush();
	};
	await Promise.all([send("failure-a"), send("failure-b")]);
	expect(capture.db.insert).toHaveBeenCalledTimes(1);
	for (const patch of capture.updates) {
		expect(collectSqlText(patch["proxy_server_request"])).toContain("retry shared block");
	}
	await send("retry");
	expect(capture.db.insert).toHaveBeenCalledTimes(2);
	expect(collectSqlText(capture.updates[2]?.["proxy_server_request"])).toContain("_litellm_ref_messages");
});
