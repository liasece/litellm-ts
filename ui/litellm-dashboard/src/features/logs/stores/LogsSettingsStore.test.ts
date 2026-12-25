import { expect, it, vi } from "vitest";
import { createLogsSettingsStore } from "./LogsSettingsStore";

it("设置未读取成功时禁止写入，删除失败时保留对话框和错误", async () => {
	const update = vi.fn();
	const deleteField = vi.fn().mockRejectedValue(new Error("offline"));
	const list = vi
		.fn()
		.mockRejectedValueOnce(new Error("timeout"))
		.mockResolvedValue([
			{ field_name: "store_prompts_in_spend_logs", field_value: "false" },
			{ field_name: "maximum_spend_logs_retention_period", field_value: "7d", stored_in_db: true },
		]);
	const store = createLogsSettingsStore({ list, update, deleteField });
	await store.show();
	await store.save();
	expect(deleteField).not.toHaveBeenCalled();
	expect(update).not.toHaveBeenCalled();
	await store.load();
	expect(store.state.storePrompts).toBe(false);
	store.setRetention("");
	await store.save();
	expect(store.state.open).toBe(true);
	expect(store.state.error).toContain("offline");
	expect(update).not.toHaveBeenCalled();
	store.dispose();
});
