import { expect, it, vi } from "vitest";
import { accessApi } from "../api/AccessApi";
import { createUsersStore } from "./UsersStore";

it("clears the email and date range in one request while retaining the organization scope", async () => {
	const users = vi.fn<typeof accessApi.users>().mockResolvedValue({ rows: [], total: 0, totalPages: 1, page: 1, pageSize: 25 });
	const store = createUsersStore(["org-a"], { ...accessApi, users });
	await store.setTimeRange({ key: "updated_at", after: "2026-01-01", before: "2026-02-01" });
	await store.filter({ email: "demo@example.com" });
	expect(users.mock.calls.at(-1)?.[0]).toMatchObject({ user_email: "demo@example.com", updated_after: "2026-01-01" });
	users.mockClear();
	store.state.page = 3;
	await store.reset();
	expect(users).toHaveBeenCalledTimes(1);
	expect(users.mock.calls[0][0]).toMatchObject({
		organization_ids: "org-a",
		user_email: "",
		page: 1,
		updated_after: undefined,
		updated_before: undefined,
	});
	store.dispose();
});
