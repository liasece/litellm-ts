import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { sessionTimelineRepositoryFor } from "../repositories/SessionTimelineRepository";
import { spendReportingRepositoryFor } from "../repositories/SpendReportingRepository";
import type * as schema from "../db/schema";
import type { SessionTimelineItem, SessionTimelinePart, SessionTimelineSourceRow } from "./sessionTimeline";
import { publishLiveResponse, registerLiveResponse, resetLiveResponseRegistry } from "./LiveResponseRegistry";
import { parseSessionPosition, type SessionPosition } from "./sessionPosition";
import {
	SESSION_TIMELINE_MAX_INLINE_IMAGE_CHARS,
	compactSessionTimelinePayload,
	createSessionTimelineStreamState,
	loadSessionTimeline,
	readSessionTimelineBatch,
	readSessionTimelineRevision,
	selectForwardTimelineWindow,
	selectTimelineWindow,
	type SessionTimelineBatch,
	type SessionTimelineBatchOptions,
	type SessionTimelineScope,
	type SessionTimelineStreamDeps,
	type SessionTimelineWindowOptions,
} from "./sessionTimelineLive";

type ReadBatch = NonNullable<SessionTimelineStreamDeps["readBatch"]>;
type ReadSettledCount = NonNullable<SessionTimelineStreamDeps["readSettledCount"]>;
type ReadInProgress = NonNullable<SessionTimelineStreamDeps["readInProgress"]>;
type ReadInProgressRevision = NonNullable<SessionTimelineStreamDeps["readInProgressRevision"]>;

const db = {} as NodePgDatabase<typeof schema>;

const scope: SessionTimelineScope = {
	groupKey: "s:session-1",
	includeAuxiliary: false,
	visibilityClause: sql`TRUE`,
	activeVisibilityClause: sql`TRUE`,
};

function rowPositionKey(row: Pick<SessionTimelineSourceRow, "startTime" | "request_id">): string {
	return `${new Date(row.startTime).toISOString()}|${row.request_id}`;
}

function sessionPositionKey(position: SessionPosition): string {
	return `${position.startTime.toISOString()}|${position.requestId}`;
}

function buildRow(overrides: Partial<SessionTimelineSourceRow> & { readonly request_id: string }): SessionTimelineSourceRow {
	const startTime = overrides.startTime ?? new Date("2026-01-01T00:00:00.000Z");
	return {
		call_type: "acompletion",
		api_key: "key-1",
		key_alias: "key-1-alias",
		spend: 0.01,
		total_tokens: 10,
		startTime: startTime,
		endTime: new Date(new Date(startTime).getTime() + 1_000),
		model: "gpt-test",
		status: "success",
		metadata_status: "success",
		error_information: null,
		request_payload: { body: { messages: [] } },
		response_payload: null,
		...overrides,
	};
}

function conversation(...contents: readonly string[]): unknown {
	return {
		body: {
			messages: contents.map((content, index) => ({
				role: index % 2 === 0 ? "user" : "assistant",
				content: content,
			})),
		},
	};
}

/** 注入确定的数据面，避免测试依赖数据库。 */
class FakeSessionStore {
	settled: SessionTimelineSourceRow[];
	active: SessionTimelineSourceRow[];
	activeRevision = "0";
	readonly batchReads: Array<string | null> = [];
	/** 历史窗口不该读取在途行；测试用它区分「没读到」与「读到了但被过滤」。 */
	inProgressReads = 0;

	constructor(settled: SessionTimelineSourceRow[], active: SessionTimelineSourceRow[] = []) {
		this.settled = settled;
		this.active = active;
	}

	readonly readBatch: ReadBatch = async (_db, _scope, options: SessionTimelineBatchOptions): Promise<SessionTimelineBatch> => {
		const since = options.since ?? null;
		this.batchReads.push(since ? since.requestId : null);
		const before = options.before ?? null;
		const after = options.after ?? null;
		const forward = options.direction === "forward" || after !== null;
		let rows = since
			? this.settled.filter((row) => rowPositionKey(row) > sessionPositionKey(since))
			: before
				? this.settled.filter((row) => rowPositionKey(row) < sessionPositionKey(before))
				: after
					? this.settled.filter((row) => rowPositionKey(row) > sessionPositionKey(after))
					: [...this.settled];
		const limit = since ? null : (options.limit ?? null);
		let hasMore = false;
		if (limit !== null && rows.length > limit) {
			rows = forward ? rows.slice(0, limit) : rows.slice(rows.length - limit);
			hasMore = true;
		}
		const first = rows[0];
		const last = rows[rows.length - 1];
		return {
			rows: rows,
			position: last ? { startTime: new Date(last.startTime), requestId: last.request_id } : (since ?? before ?? after),
			oldest: first ? { startTime: new Date(first.startTime), requestId: first.request_id } : null,
			hasMore: hasMore,
			total: this.settled.length,
			seenMessageCount: options.seenMessageCount ?? 0,
		};
	};

	readonly readSettledCount: ReadSettledCount = async () => this.settled.length;
	readonly readInProgress: ReadInProgress = async () => {
		this.inProgressReads += 1;
		return [...this.active];
	};
	readonly readInProgressRevision: ReadInProgressRevision = async () => this.activeRevision;
}

function createState(store: FakeSessionStore, window: SessionTimelineWindowOptions = {}) {
	return createSessionTimelineStreamState(
		db,
		scope,
		{
			readBatch: store.readBatch,
			readSettledCount: store.readSettledCount,
			readInProgress: store.readInProgress,
			readInProgressRevision: store.readInProgressRevision,
		},
		window,
	);
}

const settledRequest = buildRow({
	request_id: "req-settled",
	startTime: new Date("2026-01-01T00:00:00.000Z"),
	request_payload: conversation("first question"),
	response_payload: { choices: [{ message: { role: "assistant", content: "first answer" } }] },
});

/** 生成 n 条按开单时间递增的会话请求，用于窗口与翻页用例。 */
function turnRows(count: number): SessionTimelineSourceRow[] {
	return Array.from({ length: count }, (_unused, index) =>
		buildRow({
			request_id: `req-${index}`,
			startTime: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
			endTime: new Date(Date.UTC(2026, 0, 1, 0, 0, index) + 1_000),
			request_payload: conversation(`question ${index}`),
			response_payload: { choices: [{ message: { role: "assistant", content: `answer ${index}` } }] },
		}),
	);
}

const runningRequest = buildRow({
	request_id: "req-running",
	startTime: new Date("2026-01-01T00:00:10.000Z"),
	status: "in_progress",
	metadata_status: "in_progress",
	request_payload: conversation("first question", "first answer", "follow up"),
	response_payload: null,
});

describe("session timeline stream state", () => {
	it("摘要与建议保留可追溯的审计事件，不复述历史也不抢占主对话", async () => {
		const main = { ...settledRequest, branch_id: "b_1", request_message_count: 1 };
		const audit = {
			...settledRequest,
			request_id: "summary",
			session_kind: "summary",
			request_message_count: 3000,
			request_payload: conversation("internal instruction"),
			response_payload: { choices: [{ message: { role: "assistant", content: "full summary" } }] },
		};
		const checkpoint =
			"This is an automatically generated checkpoint condensing an earlier span of the conversation. <compacted-summary>summary</compacted-summary>";
		const next = {
			...main,
			request_id: "continued",
			request_branch_system_prompt: "rewritten developer header",
			session_kind: "continuation",
			request_payload: conversation(checkpoint, "first answer", "continue"),
			response_payload: null,
		};
		const store = new FakeSessionStore(
			[main, audit, next],
			[{ ...audit, request_id: "suggest", session_kind: "suggestion", status: "in_progress" }],
		);
		const result = await createState(store).snapshot();
		expect(result.branches?.map((branch) => [branch.id, branch.request_count])).toEqual([
			["default", 2],
			["auxiliary", 2],
		]);
		expect(result.summary.request_count).toBe(4);
		expect(result.data.filter((item) => item.role === "user").map((item) => item.content)).toEqual(["first question", "continue"]);
		expect(result.data.filter((item) => item.content === "first answer")).toHaveLength(1);
		expect(result.data.find((item) => item.content === checkpoint)).toMatchObject({
			role: "system",
			branch_id: "default",
			lineage_branch_id: "b_1",
		});
		expect(result.data.filter((item) => item.request_id === "summary")).toMatchObject([
			{ role: "request", auxiliary: { kind: "summary", total_tokens: 10 } },
		]);
		expect(result.active_requests[0]?.events).toMatchObject([
			{ role: "request", branch_id: "auxiliary", auxiliary: { kind: "suggestion" } },
		]);
		expect(JSON.stringify(result)).not.toContain("internal instruction");
		expect(JSON.stringify(result)).not.toContain("full summary");
	});

	it("Messages 两条短续接保留首个检查点，独立 system 不占用用户位置，紧随的真实提问仍可定位", async () => {
		const localDb = {} as NodePgDatabase<typeof schema>;
		const requests = spendReportingRepositoryFor(localDb);
		const timeline = sessionTimelineRepositoryFor(localDb);
		const checkpoint =
			"This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\nsummary example\n\nIf you need specific details from before compaction (details), read the full transcript at: /tmp/fixture.jsonl\n\nContinue the conversation from where it left off without asking the user any questions, as if the break never happened.";
		const row = {
			...settledRequest,
			call_type: "amessages",
			session_kind: "continuation",
			branch_id: "b_main",
			request_message_count: 2,
			upstream_message_count: null,
		};
		jest.spyOn(requests, "findSessionSnapshotPosition").mockResolvedValue({
			snapshotStartTime: new Date(row.startTime),
			snapshotRequestId: row.request_id,
		});
		jest.spyOn(requests, "countSpendLogs").mockResolvedValue(1);
		jest.spyOn(timeline, "listDescriptorRows").mockResolvedValue([row]);
		jest.spyOn(timeline, "listAuxiliaryRows").mockResolvedValue([{ request_id: row.request_id, request_message_count: 0 }]);
		jest.spyOn(timeline, "listPayloadRows").mockResolvedValue([
			{
				request_id: row.request_id,
				request_payload: {
					system: "rules",
					messages: [
						{ role: "user", content: checkpoint },
						{ role: "user", content: "new question" },
					],
				},
			},
		]);
		const result = await loadSessionTimeline(localDb, { ...scope, lineageBranchId: "b_main" });
		expect(result.data.filter((item) => item.role === "user").map((item) => item.content)).toEqual(["new question"]);
		expect(result.data.find((item) => item.content === checkpoint)).toMatchObject({ role: "system", lineage_branch_id: "b_main" });
	});
	it("Messages 首轮中断后上游计数变化，恢复占位只属于第二轮，不能由第三轮重扫成助手回答", async () => {
		const localDb = {} as NodePgDatabase<typeof schema>;
		const requests = spendReportingRepositoryFor(localDb);
		const timeline = sessionTimelineRepositoryFor(localDb);
		const marker = "No response requested.";
		const message = (role: string, content: string) => ({ role: role, content: content });
		const first = message("user", "first");
		const resumed = [first, message("assistant", marker), message("user", "retry")];
		const histories: Record<string, typeof resumed> = {
			aborted: [message("system", "rules"), first],
			resume: resumed,
			main: [...resumed, message("assistant", "real answer"), message("user", "follow-up")],
		};
		const rows = ["aborted", "resume", "main"].map((id, index) => ({
			...settledRequest,
			request_id: id,
			call_type: "amessages",
			branch_id: "b_main",
			status: index === 0 ? "aborted" : "success",
			session_kind: index === 1 ? "resume" : "main",
			request_message_count: 1 + index * 2,
			upstream_message_count: histories[id]!.length,
			response_payload: index === 0 ? null : message("assistant", index === 1 ? "real answer" : "done"),
			response_payload_available: true,
		}));
		jest.spyOn(requests, "findSessionSnapshotPosition").mockResolvedValue({
			snapshotStartTime: new Date(settledRequest.startTime),
			snapshotRequestId: "main",
		});
		jest.spyOn(requests, "countSpendLogs").mockResolvedValue(rows.length);
		jest.spyOn(timeline, "listDescriptorRows").mockResolvedValue(rows);
		jest.spyOn(timeline, "listAuxiliaryRows").mockResolvedValue([]);
		jest.spyOn(timeline, "listPayloadRows").mockImplementation(async (_clause, selection) => {
			const selected: Record<string, number[]> = JSON.parse(selection);
			return Object.entries(selected).map(([id, indices]) => ({
				request_id: id,
				request_payload: { messages: indices.map((i) => histories[id]![i]) },
			}));
		});
		const result = await loadSessionTimeline(localDb, { ...scope, lineageBranchId: "b_main" });
		expect(result.data.filter((event) => event.content === marker)).toMatchObject([{ role: "system", request_id: "resume" }]);
		expect(result.data.filter((event) => event.role === "assistant").map((event) => event.content)).toEqual(["real answer", "done"]);
		expect(result.data.filter((event) => event.role === "user").map((event) => event.content)).toEqual(["first", "retry", "follow-up"]);
	});
	it("旧高水位不裁掉压缩后的开头，新的计数用于续接与剪裁，辅助请求不会回表读取大快照", async () => {
		const localDb = {} as NodePgDatabase<typeof schema>;
		const requests = spendReportingRepositoryFor(localDb);
		const timeline = sessionTimelineRepositoryFor(localDb);
		const descriptor = (id: string, kind: string, count: number) => ({
			...settledRequest,
			request_id: id,
			session_kind: kind,
			request_message_count: count,
			upstream_message_count: null,
		});
		const rows = [
			descriptor("summary", "summary", 2001),
			descriptor("continue", "continuation", 100),
			descriptor("suggest", "suggestion", 3000),
			descriptor("compact", "compact", 5000),
			descriptor("turn", "main", 102),
			descriptor("trim", "prune", 104),
		];
		jest.spyOn(requests, "findSessionSnapshotPosition").mockResolvedValue({
			snapshotStartTime: new Date(settledRequest.startTime),
			snapshotRequestId: "trim",
		});
		jest.spyOn(requests, "countSpendLogs").mockResolvedValue(rows.length);
		jest.spyOn(timeline, "listDescriptorRows").mockResolvedValue(rows);
		const payload = jest.spyOn(timeline, "listPayloadRows").mockResolvedValue([]);
		const batch = await readSessionTimelineBatch(localDb, scope, { seenMessageCount: 2000 });
		const selected = JSON.parse(payload.mock.calls[0]![1]);
		expect(Object.keys(selected)).toEqual(["continue", "turn", "trim"]);
		expect(selected.continue).toHaveLength(40);
		expect(selected.continue.slice(0, 2)).toEqual([0, 1]);
		expect(selected.continue.at(-1)).toBe(99);
		expect(selected.turn).toEqual([98, 99, 100, 101]);
		expect(selected.trim).toEqual([102, 103]);
		expect(batch.seenMessageCount).toBe(104);
	});
	it.each(["forward", "backward"] as const)("补读的内部请求不能移动窗口游标或占用主请求页数 (%s)", async (direction) => {
		const localDb = {} as NodePgDatabase<typeof schema>;
		const requests = spendReportingRepositoryFor(localDb);
		const timeline = sessionTimelineRepositoryFor(localDb);
		const rows = turnRows(5).map((row) => ({ ...row, request_message_count: 5, upstream_message_count: null, messages_bytes: 200 }));
		const parent = rows[2]!;
		const child = {
			...rows[direction === "forward" ? 4 : 0]!,
			session_kind: "internal",
			internal_call_type: "builtin_capability",
			parent_request_id: parent.request_id,
		};
		const neighbor = rows[direction === "forward" ? 3 : 1]!;
		jest.spyOn(requests, "findSessionSnapshotPosition").mockResolvedValue({
			snapshotStartTime: new Date(rows[4]!.startTime),
			snapshotRequestId: rows[4]!.request_id,
		});
		jest.spyOn(requests, "countSpendLogs").mockResolvedValue(3);
		jest.spyOn(timeline, "listWindowScanRows").mockResolvedValue([parent, neighbor]);
		jest.spyOn(timeline, "listDescriptorRows").mockResolvedValue([parent, neighbor]);
		jest.spyOn(timeline, "listInternalRowsByParentIds").mockResolvedValue([child]);
		jest.spyOn(timeline, "listPayloadRows").mockResolvedValue([
			{ request_id: parent.request_id, request_payload: parent.request_payload },
		]);
		const result = await loadSessionTimeline(localDb, { ...scope, lineageBranchId: "b_test" }, {}, { direction: direction, limit: 1 });
		expect(result.window).toMatchObject({ returned_requests: 1, total_requests: 3, has_more: true });
		const cursor = direction === "forward" ? result.window?.after : result.window?.before;
		expect(parseSessionPosition(cursor, "cursor")?.requestId).toBe(parent.request_id);
		expect(result.summary.request_count).toBe(2);
	});
	it.each(["forward", "backward"] as const)("分页边界位于辅助任务之后时，用前一个主请求的消息数去重 (%s)", async (direction) => {
		const localDb = {} as NodePgDatabase<typeof schema>;
		const requests = spendReportingRepositoryFor(localDb);
		const timeline = sessionTimelineRepositoryFor(localDb);
		const descriptor = (id: string, kind: string, count: number, seconds: number) => ({
			...settledRequest,
			request_id: id,
			session_kind: kind,
			request_message_count: count,
			upstream_message_count: null,
			startTime: new Date(2026, 0, 1, 0, 0, seconds),
			messages_bytes: 1024,
		});
		const prior = descriptor("prior", "main", 120, 1);
		const cursor = descriptor("suggest", "suggestion", 1000, 2);
		const next = descriptor("next", "main", 121, 3);
		jest.spyOn(requests, "findSessionSnapshotPosition").mockResolvedValue({
			snapshotStartTime: next.startTime,
			snapshotRequestId: next.request_id,
		});
		jest.spyOn(requests, "countSpendLogs").mockResolvedValue(3);
		const scan = jest.spyOn(timeline, "listWindowScanRows");
		const manifest = jest.spyOn(timeline, "listDescriptorRows");
		if (direction === "forward") {
			scan.mockResolvedValueOnce([next]).mockResolvedValueOnce([cursor]);
			manifest.mockResolvedValueOnce([next]).mockResolvedValueOnce([prior]);
		} else {
			scan.mockResolvedValueOnce([next, cursor]);
			manifest.mockResolvedValueOnce([prior, next]);
		}
		scan.mockResolvedValueOnce([prior]);
		jest.spyOn(timeline, "listInternalRowsByParentIds").mockResolvedValue([]);
		const payload = jest.spyOn(timeline, "listPayloadRows").mockResolvedValue([]);
		const after = direction === "forward" ? { startTime: cursor.startTime, requestId: cursor.request_id } : null;
		const result = await readSessionTimelineBatch(localDb, scope, { direction: direction, limit: 1, after: after });
		expect(JSON.parse(payload.mock.calls[0]![1])).toEqual({ next: [118, 119, 120] });
		expect(result.rows.map((row) => row.request_id)).toEqual(["next"]);
		expect(result.seenMessageCount).toBe(121);
	});
	it("指定消息分支后，窗口、计数与正文都受分支和可见性限制，继承的早期消息保留且不混入在途请求", async () => {
		const localDb = {} as NodePgDatabase<typeof schema>;
		const requests = spendReportingRepositoryFor(localDb);
		const timeline = sessionTimelineRepositoryFor(localDb);
		const origin = { ...settledRequest, branch_id: "b_child", request_message_count: 65, upstream_message_count: null };
		const snapshot = jest.spyOn(requests, "findSessionSnapshotPosition").mockResolvedValue({
			snapshotStartTime: new Date(origin.startTime),
			snapshotRequestId: origin.request_id,
		});
		const count = jest.spyOn(requests, "countSpendLogs").mockResolvedValue(1);
		const scan = jest.spyOn(timeline, "listWindowScanRows").mockResolvedValue([{ ...origin, messages_bytes: 1024 }]);
		jest.spyOn(timeline, "listDescriptorRows").mockResolvedValue([origin]);
		jest.spyOn(timeline, "listInternalRowsByParentIds").mockResolvedValue([]);
		const payload = jest.spyOn(timeline, "listPayloadRows").mockResolvedValue([
			{
				request_id: origin.request_id,
				request_payload: [{ role: "user", content: "shared origin" }],
			},
		]);
		const readActive = jest.fn().mockResolvedValue([runningRequest]);
		const result = await loadSessionTimeline(
			localDb,
			{
				...scope,
				lineageBranchId: "b_child",
				visibilityClause: sql`"team_id" = ${"team-a"}`,
			},
			{ readInProgress: readActive },
			{ limit: 5 },
		);
		expect(result.window?.total_requests).toBe(1);
		expect(result.data[0]).toMatchObject({ lineage_branch_id: "b_child", content: "shared origin" });
		expect(readActive).not.toHaveBeenCalled();
		for (const clause of [snapshot.mock.calls[0]![0], count.mock.calls[0]![0], scan.mock.calls[0]![0], payload.mock.calls[0]![0]]) {
			const query = new PgDialect().sqlToQuery(clause!);
			expect(query.params).toEqual(expect.arrayContaining(["b_child", "s:session-1", "team-a"]));
		}
		expect(JSON.parse(payload.mock.calls[0]![1])[origin.request_id]).toEqual(Array.from({ length: 65 }, (_, i) => i));
	});
	it("按投影的 system key 分组旁路请求，事件带 branch_id 且默认分支最长", async () => {
		const main = buildRow({
			request_id: "req-main",
			request_message_count: 9,
			request_branch_system_key: "main-system",
			request_branch_system_prompt: "主会话系统",
			request_payload: conversation("main question"),
			response_payload: { choices: [{ message: { role: "assistant", content: "main answer" } }] },
		});
		const side = buildRow({
			request_id: "req-side",
			startTime: new Date("2026-01-01T00:00:02.000Z"),
			request_message_count: 3,
			request_branch_system_key: "side-system",
			request_branch_system_prompt: "下一条用户消息建议",
			request_payload: conversation("suggested follow up"),
			response_payload: { choices: [{ message: { role: "assistant", content: "suggestion" } }] },
		});
		const store = new FakeSessionStore([main, side]);
		const snapshot = await createState(store).snapshot();

		expect(snapshot.branches?.map((branch) => [branch.label, branch.message_count])).toEqual([
			["主会话系统", 9],
			["下一条用户消息建议", 3],
		]);
		expect(snapshot.data.every((event) => Boolean(event.branch_id))).toBe(true);
		expect(new Set(snapshot.data.map((event) => event.branch_id))).toEqual(new Set(snapshot.branches?.map((branch) => branch.id)));
	});

	it("keeps in-progress requests out of settled data and only adds their new messages", async () => {
		const store = new FakeSessionStore([settledRequest], [runningRequest]);
		const state = createState(store);

		const snapshot = await state.snapshot();

		expect(new Set(snapshot.data.map((event) => event.request_id))).toEqual(new Set(["req-settled"]));
		expect(snapshot.active_requests.map((group) => group.request_id)).toEqual(["req-running"]);
		const activeContents = snapshot.active_requests[0]!.events.map((event) => event.content);
		expect(activeContents).toContain("follow up");
		// 进行中请求的请求体包含完整历史，已经落库的消息不能重复出现。
		expect(activeContents).not.toContain("first question");
		expect(snapshot.summary.in_progress_request_count).toBe(1);
		expect(snapshot.summary.request_count).toBe(2);
	});

	it("进行中的请求不把会话开头的 system 当成新事件刷到顶部", async () => {
		const systemPrompt = "You are an AI agent powered by DeepSeek Harness.";
		const active = buildRow({
			request_id: "req-running",
			startTime: new Date("2026-01-01T00:00:10.000Z"),
			status: "in_progress",
			metadata_status: "in_progress",
			request_payload: {
				body: {
					messages: [
						{ role: "system", content: systemPrompt },
						{ role: "user", content: "first question" },
						{ role: "assistant", content: "first answer" },
						{ role: "user", content: "follow up" },
					],
				},
			},
			response_payload: null,
		});
		const store = new FakeSessionStore([settledRequest], [active]);
		const state = createState(store);
		const snapshot = await state.snapshot();

		const activeEvents = snapshot.active_requests[0]!.events;
		expect(activeEvents.some((event) => event.role === "system")).toBe(false);
		expect(activeEvents.map((event) => event.content)).toContain("follow up");

		// 结算后 system 仍由真正包含它的落库行展示一次，进行中阶段的抑制不能污染 seen 集合。
		store.active = [];
		store.activeRevision = "1";
		store.settled = [
			settledRequest,
			buildRow({
				request_id: "req-running",
				startTime: new Date("2026-01-01T00:00:10.000Z"),
				endTime: new Date("2026-01-01T00:00:20.000Z"),
				request_payload: {
					body: {
						messages: [
							{ role: "system", content: systemPrompt },
							{ role: "user", content: "first question" },
							{ role: "assistant", content: "first answer" },
							{ role: "user", content: "follow up" },
						],
					},
				},
				response_payload: { choices: [{ message: { role: "assistant", content: "second answer" } }] },
			}),
		];
		const update = await state.refresh();

		expect(update).not.toBeNull();
		const systemEvents = update!.upsert.filter((event) => event.role === "system");
		expect(systemEvents.map((event) => event.content)).toEqual([systemPrompt]);
	});

	it("进行中的请求展示最终上游消息里的私有工具调用与结果", async () => {
		const active = buildRow({
			request_id: "req-running",
			startTime: new Date("2026-01-01T00:00:10.000Z"),
			status: "in_progress",
			metadata_status: "in_progress",
			request_payload_upstream: true,
			request_payload: {
				messages: [
					{ role: "user", content: "first question" },
					{
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "call_00_create",
								type: "function",
								function: { name: "litellm__image_create", arguments: '{"prompt":"一只金毛幼犬"}' },
							},
						],
					},
					{ role: "tool", tool_call_id: "call_00_create", content: "已生成图片" },
				],
			},
			response_payload: null,
		});
		const state = createState(new FakeSessionStore([settledRequest], [active]));

		const snapshot = await state.snapshot();
		const events = snapshot.active_requests[0]!.events;

		expect(events.map((event) => event.content)).toContain("已生成图片");
		expect(events.some((event) => event.private_tool_call)).toBe(false);
	});

	it("stays silent when neither settled nor in-progress rows changed", async () => {
		const store = new FakeSessionStore([settledRequest], [runningRequest]);
		const state = createState(store);

		await state.snapshot();

		expect(await state.refresh()).toBeNull();
	});

	it("moves a settled request from the overlay into settled events with the same ids", async () => {
		const store = new FakeSessionStore([settledRequest], [runningRequest]);
		const state = createState(store);
		const snapshot = await state.snapshot();
		const overlayIds = snapshot.active_requests[0]!.events.map((event) => event.id);

		store.active = [];
		store.activeRevision = "1";
		store.settled = [
			settledRequest,
			buildRow({
				request_id: "req-running",
				startTime: new Date("2026-01-01T00:00:10.000Z"),
				endTime: new Date("2026-01-01T00:00:20.000Z"),
				request_payload: conversation("first question", "first answer", "follow up"),
				response_payload: { choices: [{ message: { role: "assistant", content: "second answer" } }] },
			}),
		];

		const update = await state.refresh();

		expect(update).not.toBeNull();
		expect(update!.active_requests).toEqual([]);
		expect(update!.upsert.length).toBeGreaterThan(0);
		expect(update!.upsert.every((event) => event.request_id === "req-running")).toBe(true);
		const settledIds = new Set(update!.upsert.map((event) => event.id));
		// 结算不改变事件 id，前端按 id 渲染的列表因此不会闪断。
		for (const id of overlayIds) {
			expect(settledIds.has(id)).toBe(true);
		}
		expect(update!.summary.in_progress_request_count).toBe(0);
	});

	it("pushes only the overlay when an in-progress request records more output", async () => {
		const store = new FakeSessionStore([settledRequest], [runningRequest]);
		const state = createState(store);
		await state.snapshot();

		store.active = [
			buildRow({
				request_id: "req-running",
				startTime: new Date("2026-01-01T00:00:10.000Z"),
				status: "in_progress",
				metadata_status: "in_progress",
				request_payload: conversation("first question", "first answer", "follow up"),
				response_payload: {
					choices: [{ message: { role: "assistant", content: "streaming partial output" } }],
				},
			}),
		];
		store.activeRevision = "1";

		const update = await state.refresh();

		expect(update).not.toBeNull();
		expect(update!.upsert).toEqual([]);
		expect(update!.order).toBeUndefined();
		const contents = update!.active_requests[0]!.events.map((event) => event.content);
		expect(contents).toContain("streaming partial output");
		expect(update!.summary.in_progress_request_count).toBe(1);
	});

	it("进行中请求的正文只更新在内存里时也会推送", async () => {
		resetLiveResponseRegistry();
		const store = new FakeSessionStore([settledRequest], [runningRequest]);
		const state = createState(store);
		await state.snapshot();

		// 数据库指纹没变（updated_at 不会被内存推送推进），只有执行流发布了新正文。
		registerLiveResponse("req-running", () => ({
			response: { choices: [{ message: { role: "assistant", content: "memory only output" } }] },
			usage: { prompt_tokens: 3, completion_tokens: 9, total_tokens: 12 },
		}));
		publishLiveResponse("req-running", {
			response: { choices: [{ message: { role: "assistant", content: "memory only output" } }] },
			usage: { prompt_tokens: 3, completion_tokens: 9, total_tokens: 12 },
		});

		const update = await state.refresh();

		expect(update).not.toBeNull();
		const contents = update!.active_requests[0]!.events.map((event) => event.content);
		expect(contents).toContain("memory only output");
	});

	it("rebuilds from a full scan when a late request settles before the cursor", async () => {
		const first = buildRow({
			request_id: "req-first",
			startTime: new Date("2026-01-01T00:00:00.000Z"),
			request_payload: conversation("first question"),
			response_payload: { choices: [{ message: { role: "assistant", content: "first answer" } }] },
		});
		const last = buildRow({
			request_id: "req-last",
			startTime: new Date("2026-01-01T00:00:30.000Z"),
			request_payload: conversation("late question"),
			response_payload: { choices: [{ message: { role: "assistant", content: "late answer" } }] },
		});
		const store = new FakeSessionStore([first, last]);
		const state = createState(store);
		await state.snapshot();

		const late = buildRow({
			request_id: "req-late",
			startTime: new Date("2026-01-01T00:00:10.000Z"),
			request_payload: conversation("retried question"),
			response_payload: { choices: [{ message: { role: "assistant", content: "retried answer" } }] },
		});
		store.settled = [first, late, last];

		const update = await state.refresh();

		expect(update).not.toBeNull();
		// 先尝试游标增量，发现增量覆盖不全（总数变多但游标后没有行）后整段重读，
		// 否则游标之前的迟到请求会永远漏掉。
		expect(store.batchReads).toEqual([null, "req-last", null]);
		const order = update!.order ?? [];
		const requestOrder = order.map((id) => id.split(":")[0]).filter((requestId, index, all) => all.indexOf(requestId) === index);
		expect(requestOrder).toEqual(["req-first", "req-late", "req-last"]);
	});

	it("把后到的父请求与已落库内部调用重新聚合，并用 removed 撤掉独立事件", async () => {
		const internal = buildRow({
			request_id: "web-handler",
			call_type: "asearch",
			model: "gpt-5.4-mini",
			startTime: new Date("2026-01-01T00:00:00.500Z"),
			endTime: new Date("2026-01-01T00:00:01.200Z"),
			internal_call_type: "builtin_capability",
			builtin_capability: "web",
			builtin_capability_stage: "handler",
			parent_request_id: "web-parent",
			tool_call_id: "call_web_1",
			builtin_capability_arguments: { query: "timeline" },
			response_payload: { choices: [{ message: { role: "assistant", content: "搜索结果摘要" } }] },
		});
		const store = new FakeSessionStore([internal]);
		const state = createState(store);
		const snapshot = await state.snapshot();

		expect(snapshot.data.map((event) => event.id)).toEqual(["web-handler:internal"]);

		store.settled = [
			buildRow({
				request_id: "web-parent",
				startTime: new Date("2026-01-01T00:00:00.000Z"),
				endTime: new Date("2026-01-01T00:00:02.000Z"),
				request_payload_upstream: true,
				request_payload: {
					messages: [
						{ role: "user", content: "查一下" },
						{
							role: "assistant",
							content: "",
							tool_calls: [
								{
									id: "call_web_1",
									type: "function",
									function: { name: "litellm__web_search", arguments: '{"query":"timeline"}' },
								},
							],
						},
						{ role: "tool", tool_call_id: "call_web_1", content: "结果摘要" },
					],
				},
				response_payload: { choices: [{ message: { role: "assistant", content: "完成" } }] },
			}),
			internal,
		];
		const update = await state.refresh();

		expect(update).not.toBeNull();
		expect(update!.removed).toContain("web-handler:internal");
		const toolEvent = update!.upsert.find((event) => event.role === "tool");
		expect(toolEvent).toMatchObject({
			request_id: "web-parent",
			internal_calls: [expect.objectContaining({ id: "web-handler:internal", output: "搜索结果摘要" })],
		});
		expect(update!.order ?? []).not.toContain("web-handler:internal");
	});

	it("limits the snapshot to the newest window and hands back a cursor for older requests", async () => {
		const store = new FakeSessionStore(turnRows(4));
		const state = createState(store, { limit: 2 });

		const snapshot = await state.snapshot();

		const contents = snapshot.data.map((event) => event.content);
		expect(contents).toContain("question 2");
		expect(contents).toContain("question 3");
		expect(contents).not.toContain("question 0");
		expect(snapshot.window).toEqual({
			returned_requests: 2,
			total_requests: 4,
			has_more: true,
			before: expect.any(String),
			after: expect.any(String),
			limit: 2,
		});

		const olderState = createState(store, {
			limit: 2,
			before: parseSessionPosition(snapshot.window?.before, "before"),
		});
		const older = await olderState.snapshot();

		expect(older.data.map((event) => event.content)).toEqual(expect.arrayContaining(["question 0", "question 1"]));
		expect(older.data.map((event) => event.content)).not.toContain("question 3");
		expect(older.window).toEqual({
			returned_requests: 2,
			total_requests: 4,
			has_more: false,
			before: null,
			after: expect.any(String),
			limit: 2,
		});
	});

	it("从最早窗口或历史游标翻页时不读取在途请求", async () => {
		const store = new FakeSessionStore(turnRows(4), [runningRequest]);

		const forward = await createState(store, { limit: 2, direction: "forward" }).snapshot();
		expect(forward.active_requests).toEqual([]);
		expect(store.inProgressReads).toBe(0);

		const cursor = parseSessionPosition(forward.window?.after, "after");
		const newer = await createState(store, { limit: 2, direction: "forward", after: cursor }).snapshot();
		expect(newer.active_requests).toEqual([]);
		expect(store.inProgressReads).toBe(0);

		const live = await createState(store, { limit: 2 }).snapshot();
		expect(live.active_requests.map((request) => request.request_id)).toEqual(["req-running"]);
		expect(store.inProgressReads).toBe(1);

		const older = await createState(store, { limit: 2, before: parseSessionPosition(live.window?.before, "before") }).snapshot();
		expect(older.active_requests).toEqual([]);
		expect(store.inProgressReads).toBe(1);
	});

	it("starts from the earliest window and hands back a cursor for newer requests", async () => {
		const store = new FakeSessionStore(turnRows(4));
		const state = createState(store, { limit: 2, direction: "forward" });

		const snapshot = await state.snapshot();

		const contents = snapshot.data.map((event) => event.content);
		expect(contents).toContain("question 0");
		expect(contents).toContain("question 1");
		expect(contents).not.toContain("question 2");
		expect(snapshot.window).toEqual({
			returned_requests: 2,
			total_requests: 4,
			has_more: true,
			before: null,
			after: expect.any(String),
			limit: 2,
		});

		const newerState = createState(store, {
			limit: 2,
			direction: "forward",
			after: parseSessionPosition(snapshot.window?.after, "after"),
		});
		const newer = await newerState.snapshot();

		expect(newer.data.map((event) => event.content)).toEqual(expect.arrayContaining(["question 2", "question 3"]));
		expect(newer.data.map((event) => event.content)).not.toContain("question 0");
		expect(newer.window).toEqual({
			returned_requests: 2,
			total_requests: 4,
			has_more: false,
			before: null,
			after: expect.any(String),
			limit: 2,
		});
	});

	it("keeps appending only new settled rows after a windowed snapshot", async () => {
		const rows = turnRows(3);
		const store = new FakeSessionStore(rows);
		const state = createState(store, { limit: 2 });
		await state.snapshot();

		store.settled = [...rows, turnRows(4)[3]!];
		const update = await state.refresh();

		expect(update).not.toBeNull();
		expect(new Set(update!.upsert.map((event) => event.request_id))).toEqual(new Set(["req-3"]));
		expect(store.batchReads).toEqual([null, "req-2"]);
	});
});

describe("selectForwardTimelineWindow", () => {
	it("takes the earliest rows in ascending order and reports more newer rows", () => {
		const rows = [
			{ messages_bytes: 1024, name: "newest", request_id: "req-2", startTime: new Date("2026-01-01T00:00:02.000Z") },
			{ messages_bytes: 1024, name: "middle", request_id: "req-1", startTime: new Date("2026-01-01T00:00:01.000Z") },
			{ messages_bytes: 1024, name: "oldest", request_id: "req-0", startTime: new Date("2026-01-01T00:00:00.000Z") },
		];

		const window = selectForwardTimelineWindow(rows, 2, 1024 * 1024);

		expect(window.rows.map((row) => row.name)).toEqual(["oldest", "middle"]);
		expect(window.hasMore).toBe(true);
	});

	it("stops at the byte budget but always keeps the earliest row", () => {
		const rows = [
			{ messages_bytes: 70 * 1024 * 1024, name: "oldest", request_id: "req-0", startTime: new Date("2026-01-01T00:00:00.000Z") },
			{ messages_bytes: 70 * 1024 * 1024, name: "newer", request_id: "req-1", startTime: new Date("2026-01-01T00:00:01.000Z") },
		];

		const window = selectForwardTimelineWindow(rows, 50, 24 * 1024 * 1024);

		expect(window.rows.map((row) => row.name)).toEqual(["oldest"]);
		expect(window.hasMore).toBe(true);
	});
});

describe("selectTimelineWindow", () => {
	it("takes the newest rows in ascending order and reports the next older row as predecessor", () => {
		const rows = [
			{ messages_bytes: 1024, name: "newest", request_id: "req-2", startTime: new Date("2026-01-01T00:00:02.000Z") },
			{ messages_bytes: 1024, name: "middle", request_id: "req-1", startTime: new Date("2026-01-01T00:00:01.000Z") },
			{ messages_bytes: 1024, name: "oldest", request_id: "req-0", startTime: new Date("2026-01-01T00:00:00.000Z") },
		];

		const window = selectTimelineWindow(rows, 2, 1024 * 1024);

		// 返回顺序固定为位置升序，与读取顺序无关。
		expect(window.rows.map((row) => row.name)).toEqual(["middle", "newest"]);
		expect(window.hasMore).toBe(true);
		expect(window.predecessor?.name).toBe("oldest");
	});

	it("stops at the byte budget but always keeps the newest row", () => {
		const rows = [
			{ messages_bytes: 70 * 1024 * 1024, name: "newest", request_id: "req-9", startTime: new Date("2026-01-01T00:00:09.000Z") },
			{ messages_bytes: 70 * 1024 * 1024, name: "older", request_id: "req-8", startTime: new Date("2026-01-01T00:00:08.000Z") },
		];

		const window = selectTimelineWindow(rows, 50, 24 * 1024 * 1024);

		// 单行就超过预算时仍然返回最新一行，否则长会话会读不到任何内容。
		expect(window.rows.map((row) => row.name)).toEqual(["newest"]);
		expect(window.hasMore).toBe(true);
		expect(window.predecessor?.name).toBe("older");
	});

	it("returns every row when the session fits the budget", () => {
		const rows = [{ messages_bytes: 2048, name: "only", request_id: "req-0", startTime: new Date("2026-01-01T00:00:00.000Z") }];

		const window = selectTimelineWindow(rows, 50, 1024 * 1024);

		expect(window.rows).toEqual(rows);
		expect(window.hasMore).toBe(false);
		expect(window.predecessor).toBeNull();
	});
});

describe("compactSessionTimelinePayload", () => {
	const summary = {
		keys: [],
		request_count: 1,
		event_count: 1,
		total_spend: 0,
		total_tokens: 0,
		duration_seconds: 0,
		start_time: null,
		end_time: null,
		filtered_request_count: 0,
		in_progress_request_count: 0,
	};
	const item = (parts: SessionTimelinePart[]): SessionTimelineItem => ({
		id: "event-1",
		request_id: "request-1",
		role: "tool",
		label: "Tool result",
		timestamp: "2026-01-01T00:00:00Z",
		model: "gpt-test",
		content: "summary",
		parts,
	});

	it("省略工具结果里与结构化 parts 重复的原始 data", () => {
		const toolResult: SessionTimelinePart = {
			kind: "tool_result",
			label: "Tool result",
			text: "summary",
			data: { type: "image", source: { data: "a".repeat(1024) } },
			parts: [{ kind: "text", label: "Text", text: "nested" }],
		};
		const payload = compactSessionTimelinePayload({ data: [item([toolResult])], summary, active_requests: [] });
		const compacted = payload.data[0]?.parts?.[0];
		expect(compacted?.data).toBeUndefined();
		expect(compacted?.text).toBe("summary");
		expect(compacted?.parts).toEqual([{ kind: "text", label: "Text", text: "nested" }]);
	});

	it("内联图片超过阈值时换成受签名的按需引用，并保留结构化 parts 的其余内容", () => {
		const source = `data:image/png;base64,${"a".repeat(SESSION_TIMELINE_MAX_INLINE_IMAGE_CHARS + 1)}`;
		const image: SessionTimelinePart = {
			kind: "image",
			label: "Image",
			text: source,
			data: { src: source, mimeType: "image/png" },
		};
		const payload = compactSessionTimelinePayload({ data: [item([image])], summary, active_requests: [] });
		const compacted = payload.data[0]?.parts?.[0];
		expect(compacted?.text).toBeUndefined();
		expect(compacted?.data).toEqual({ imageRef: expect.any(String), mimeType: "image/png" });
		expect(String((compacted?.data as Record<string, unknown>).imageRef)).not.toContain("data:image");
	});

	it("缓存的图片引用在临近过期前刷新，避免长时间打开的页面拿到过期链接", () => {
		const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
		try {
			const source = `data:image/png;base64,${"a".repeat(SESSION_TIMELINE_MAX_INLINE_IMAGE_CHARS + 1)}`;
			const image: SessionTimelinePart = {
				kind: "image",
				label: "Image",
				data: { src: source, mimeType: "image/png" },
			};
			const event = item([image]);
			const first = compactSessionTimelinePayload({ data: [event], summary, active_requests: [] });
			const firstRef = (first.data[0]?.parts?.[0]?.data as Record<string, unknown>).imageRef;

			now.mockReturnValue(1_000_000 + 10 * 60 * 1000);
			const reused = compactSessionTimelinePayload({ data: [event], summary, active_requests: [] });
			expect((reused.data[0]?.parts?.[0]?.data as Record<string, unknown>).imageRef).toBe(firstRef);

			now.mockReturnValue(1_000_000 + 31 * 60 * 1000);
			const refreshed = compactSessionTimelinePayload({ data: [event], summary, active_requests: [] });
			expect((refreshed.data[0]?.parts?.[0]?.data as Record<string, unknown>).imageRef).not.toBe(firstRef);
		} finally {
			now.mockRestore();
		}
	});

	it("小图片和没有结构化 parts 的工具结果保持原引用", () => {
		const smallImage: SessionTimelinePart = {
			kind: "image",
			label: "Image",
			text: "data:image/png;base64,abc",
			data: { src: "data:image/png;base64,abc", mimeType: "image/png" },
		};
		const toolResult: SessionTimelinePart = { kind: "tool_result", label: "Tool result", text: "done", data: { ok: true } };
		const event = item([smallImage, toolResult]);
		const payload = compactSessionTimelinePayload({ data: [event], summary, active_requests: [] });
		expect(payload.data[0]).toBe(event);
	});
});

it("通知版本只跟随当前可见的流、已落库数量及分支，不读取正文", async () => {
	const localDb = {} as NodePgDatabase<typeof schema>;
	const repo = sessionTimelineRepositoryFor(localDb);
	const count = jest.spyOn(spendReportingRepositoryFor(localDb), "countSpendLogs").mockResolvedValue(1);
	const versions = jest.spyOn(repo, "listActiveVersions").mockResolvedValue([{ requestId: "running", updatedAt: new Date(0) }]);
	const release = registerLiveResponse("running", () => null);
	const hidden = registerLiveResponse("hidden", () => null);
	try {
		const initial = await readSessionTimelineRevision(localDb, scope);
		publishLiveResponse("hidden", { text: "private" });
		expect(await readSessionTimelineRevision(localDb, scope)).toBe(initial);
		publishLiveResponse("running", { text: "visible" });
		const changed = await readSessionTimelineRevision(localDb, scope);
		expect(changed).not.toBe(initial);
		count.mockResolvedValue(2);
		expect(await readSessionTimelineRevision(localDb, scope)).not.toBe(changed);
		versions.mockClear();
		await readSessionTimelineRevision(localDb, { ...scope, lineageBranchId: "b_child" });
		expect(versions).not.toHaveBeenCalled();
	} finally {
		release();
		hidden();
	}
});
