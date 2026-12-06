/**
 * 端用户负结果缓存的契约测试。
 *
 * 端用户表在生产上长期是 0 行，而每个推理请求都会按主键查一次；负结果不缓存时
 * 这次查询就落在首个上游请求之前。这里钉住两件事：查不到的 ID 不重复回库，
 * 以及写入之后立刻可见。
 */
import type { DrizzleDb } from "../core/db/Database";
import { EndUserRepository, resetEndUserMissingCache } from "./EndUserRepository";

/**
 * 假库：统计按主键查询的次数，行内容由用例控制。
 * @param rows - 按主键查询返回的行
 */
function createFakeDb(rows: { userId: string }[]): { db: DrizzleDb; selects: () => number; inserts: () => number } {
	let selects = 0;
	let inserts = 0;
	let db: Record<string, unknown>;
	db = {
		select: jest.fn(() => {
			selects += 1;
			const result = Promise.resolve(rows) as unknown as Record<string, unknown>;
			result["from"] = jest.fn(() => ({ where: jest.fn(() => ({ limit: jest.fn(() => Promise.resolve(rows)) })) }));
			return result;
		}),
		insert: jest.fn(() => ({
			values: jest.fn(() => {
				inserts += 1;
				return { returning: jest.fn(() => Promise.resolve(rows.slice(0, 1))) };
			}),
		})),
		update: jest.fn(() => ({ set: jest.fn(() => ({ where: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([])) })) })) })),
		delete: jest.fn(() => ({ where: jest.fn(() => Promise.resolve({ rowCount: 0 })) })),
	};
	return { db: db as unknown as DrizzleDb, selects: () => selects, inserts: () => inserts };
}

describe("端用户负结果缓存", () => {
	beforeEach(() => {
		resetEndUserMissingCache();
	});

	it("查不到的端用户在缓存有效期内不再回库", async () => {
		const { db, selects } = createFakeDb([]);
		const repository = new EndUserRepository(db);

		await expect(repository.findById("end-user-1")).resolves.toBeNull();
		await expect(repository.findById("end-user-1")).resolves.toBeNull();
		expect(selects()).toBe(1);

		// 另一个 ID 仍然各自查询：负结果只对确认过的 ID 生效。
		await expect(repository.findById("end-user-2")).resolves.toBeNull();
		expect(selects()).toBe(2);
	});

	it("新建端用户后同一 ID 立刻可见，不会再被负结果挡住", async () => {
		const rows: { userId: string }[] = [];
		const { db } = createFakeDb(rows);
		const repository = new EndUserRepository(db);

		await expect(repository.findById("end-user-1")).resolves.toBeNull();
		const created = { userId: "end-user-1" };
		rows.push(created);
		await expect(repository.create(created as never)).resolves.toEqual(created);
		await expect(repository.findById("end-user-1")).resolves.toEqual(created);
	});
});
