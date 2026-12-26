import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../../../db/schema";
import { webUiSupportRepositoryFor } from "../../../repositories/WebUiSupportRepository";
import { UsageActivityCache } from "../../UsageActivityCache";
import { buildDailyActivityHandler } from "./handler";
import type { DailyActivityRow } from "./aggregation";

it("并发的费用和模型视图只读一份密钥归属，下次查看能看到更名", async () => {
	const db = drizzle.mock({ schema });
	const repository = webUiSupportRepositoryFor(db);
	jest.spyOn(repository, "readRawCoverageFirstTimestamp").mockResolvedValue(new Date("2026-01-01T00:00:00Z"));
	const rows = jest
		.spyOn(repository, "listLocalDailyActivityRows")
		.mockResolvedValue([{ date: "2026-01-02", model: "example", api_key: "hash", api_requests: 2, spend: 0.3 }]);
	const key = { token: "hash", teamId: null, keyName: null };
	const keys = jest
		.spyOn(repository, "listActiveKeyMetadata")
		.mockResolvedValueOnce([{ ...key, keyAlias: "first" }])
		.mockResolvedValue([{ ...key, keyAlias: "renamed" }]);
	const handler = buildDailyActivityHandler(
		db,
		{ entityField: "user_id", filterParam: "user_ids" },
		true,
		new UsageActivityCache<readonly DailyActivityRow[]>(),
	);
	const request = (view: string) =>
		handler({
			auth: { api_key: "", user_role: "proxy_admin" },
			query: { start_date: "2026-01-02", end_date: "2026-01-02", timezone_name: "Asia/Shanghai", view },
		});
	const [summary, detail] = await Promise.all([request("summary"), request("models")]);
	expect(rows).toHaveBeenCalledTimes(1);
	expect(keys).toHaveBeenCalledTimes(1);
	expect(summary).toMatchObject({ dimensions: { api_keys: [{ metadata: { key_alias: "first" } }] } });
	expect(detail).toMatchObject({ items: [{ top_api_keys: [{ metadata: { key_alias: "first" } }] }] });
	await expect(request("api_keys")).resolves.toMatchObject({ items: [{ metadata: { key_alias: "renamed" } }] });
});
