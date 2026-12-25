import type { UiTableFilterChoice } from "../../platform/support/UiTableFilterModels";
import { record } from "./LogsPresentationLogic";

/**
 * 把 `/customer/list` 的响应映射成筛选候选项；非字符串 user_id 的行跳过。
 * @param data - 服务端返回的端用户数组
 */
export function endUserChoices(data: unknown): UiTableFilterChoice[] {
	if (!Array.isArray(data)) return [];
	return data.flatMap((item) => {
		const id = record(item).user_id;
		return typeof id === "string" && id ? [{ label: id, value: id }] : [];
	});
}
