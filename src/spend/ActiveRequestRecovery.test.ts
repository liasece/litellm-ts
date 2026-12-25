import { dbConfigProvider } from "../core/config/DbConfigProvider";
import * as privacy from "./log/SpendLogPrivacy";
import { spendLogRevision } from "./spendLogChangeFeed";
import { abortOrphanedActiveRequests, reapExpiredActiveRequests } from "./ActiveRequestRecovery";

/** 拼出 drizzle `sql` 模板的文本形态（参数值不参与断言）。 */
function sqlText(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(sqlText).join("");
	}
	if (value && typeof value === "object") {
		const record = value as { queryChunks?: unknown[]; value?: unknown };
		if (record.queryChunks) {
			return record.queryChunks.map(sqlText).join("");
		}
		if (Array.isArray(record.value)) {
			return record.value.map(sqlText).join("");
		}
	}
	return "";
}

function captureStatements(): { execute: jest.Mock; statements: string[] } {
	const statements: string[] = [];
	const execute = jest.fn(async (statement: unknown) => {
		statements.push(sqlText(statement));
		return { rows: [] };
	});
	return { execute, statements };
}

function runWith(execute: jest.Mock) {
	return { transaction: (callback: (tx: { execute: jest.Mock }) => Promise<number>) => callback({ execute }) } as never;
}

describe("active request startup recovery", () => {
	afterEach(() => jest.restoreAllMocks());
	it.each([abortOrphanedActiveRequests, reapExpiredActiveRequests])(
		"下游关闭正文或裁剪会话键时仍完成结算，不再尝试归并",
		async (recover) => {
			const store = jest.spyOn(privacy, "shouldStorePromptsAndResponsesInSpendLogs").mockResolvedValue(false);
			jest.spyOn(privacy, "shouldStoreUpstreamLogsInSpendLogs").mockResolvedValue(false);
			const config = jest.spyOn(dbConfigProvider, "getEffectiveParam").mockResolvedValue({});
			const execute = jest.fn().mockResolvedValue({ rows: [{ request_id: "req" }] });
			const db = runWith(execute);
			await expect(recover(db)).resolves.toBe(1);
			store.mockResolvedValue(true);
			config.mockResolvedValue({ spend_logs_metadata_fields: { exclude: ["session_group_key"] } });
			await expect(recover(db)).resolves.toBe(1);
			expect(execute).toHaveBeenCalledTimes(2);
		},
	);

	it("中断流水先提交，随后用保留的输入补分支；归并失败不回滚回收", async () => {
		jest.spyOn(privacy, "shouldStorePromptsAndResponsesInSpendLogs").mockResolvedValue(true);
		const operations: string[] = [];
		const initial = spendLogRevision();
		const execute = jest.fn(async (statement: unknown) => {
			const text = sqlText(statement);
			if (text.includes("WITH orphaned")) {
				operations.push("recover");
				return { rows: [{ request_id: "req-a" }] };
			}
			if (text.includes("litellm_assign_snapshot")) {
				operations.push(spendLogRevision() === initial ? "link" : "notified before link");
				throw new Error("simulated failure");
			}
			return {
				rows: [
					{
						request_id: "req-a",
						call_type: "amessages",
						groupKey: "s:group",
						api_key: "owner",
						messages: {},
						proxy_server_request: { body: { messages: [{ role: "user", content: "test" }] } },
					},
				],
			};
		});
		const transaction = async (callback: (tx: { execute: typeof execute }) => Promise<unknown>) => {
			const result = await callback({ execute: execute });
			operations.push("committed");
			return result;
		};
		await expect(abortOrphanedActiveRequests({ transaction: transaction } as never)).resolves.toBe(1);
		expect(operations).toEqual(["recover", "committed", "link"]);
		expect(spendLogRevision()).toBe(initial + 1);
	});

	it("returns zero when the previous process left no active requests", async () => {
		const execute = jest.fn().mockResolvedValue({ rows: [] });
		const transaction = jest.fn((callback: (tx: { execute: typeof execute }) => Promise<number>) => callback({ execute: execute }));

		await expect(abortOrphanedActiveRequests({ transaction: transaction } as never)).resolves.toBe(0);
	});

	it("两条恢复 INSERT 都同时写入过滤列和 Usage 投影列", async () => {
		// 这两条语句是近乎重复的：漏改其中一条会让被回收的行在 Logs 表头过滤或 Usage
		// 本地时区聚合里缺失（列值为空），而现象只在重启或租约过期后才出现，所以在这里锁定契约。
		const { execute, statements } = captureStatements();
		await abortOrphanedActiveRequests(runWith(execute), new Date("2026-07-27T12:00:00.000Z"));
		await reapExpiredActiveRequests(runWith(execute), new Date("2026-07-27T12:00:00.000Z"));

		expect(statements).toHaveLength(2);
		for (const statement of statements) {
			expect(statement).toContain("key_alias");
			expect(statement).toContain("error_code");
			expect(statement).toContain("metadata ->> 'user_api_key_alias'");
			expect(statement).toContain("cache_read_input_tokens");
			expect(statement).toContain("cache_creation_input_tokens");
			expect(statement).toContain("resolved_model_group");
			expect(statement).toContain("upstream_model");
			expect(statement).toContain("upstream_request");
			expect(statement).toContain("COALESCE(split_part(\"proxy_server_request\" ->> 'url', '?', 1), '')");
		}
		expect(statements[0]).toContain("'SERVER_RESTART'");
		expect(statements[1]).toContain("'LEASE_EXPIRED'");
	});
});
