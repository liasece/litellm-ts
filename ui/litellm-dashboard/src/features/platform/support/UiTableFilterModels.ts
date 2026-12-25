import type { FunctionalComponent, InjectionKey } from "vue";
import type { UiTableFilterChoice, UiTableFilterRemoteControl } from "../support/FilterChoices";
export type { UiTableFilterChoice, UiTableFilterRemoteControl } from "../support/FilterChoices";

/** 应用可装配带图标的标签；没有渲染器的运行环境仍显示完整文本。 */
export const filterLabelKey: InjectionKey<FunctionalComponent<{ icon: string; text: string }>> = Symbol("filter-label");

/** 列筛选的匹配方式：fuzzy 为不区分大小写的包含，exact 为不区分大小写的等值。 */
export type UiTableFilterMatch = "fuzzy" | "exact";

/** 文本筛选：输入框加包含/等于切换。 */
export interface UiTableFilterTextControl {
	kind: "text";
	placeholder?: string;
	match?: UiTableFilterMatch;
}

/** 枚举筛选：面板直接列出候选值，允许输入自定义值时提交输入文本。 */
export interface UiTableFilterSelectControl {
	kind: "select";
	options: readonly UiTableFilterChoice[];
	searchable?: boolean;
	creatable?: boolean;
	/** 允许同时选中多个值；提交时每个值各占一条筛选条件。 */
	multiple?: boolean;
}

export type UiTableFilterControl = UiTableFilterTextControl | UiTableFilterSelectControl | UiTableFilterRemoteControl;

/** 表头某列可声明一个或多个筛选字段，同一列共用同一个筛选面板。 */
export interface UiTableFilterField {
	/** 筛选键；服务端列表用它映射查询参数，前端列表用它读取行字段。 */
	key: string;
	/** 面板字段名，也是筛选标签的前缀。 */
	label: string;
	control: UiTableFilterControl;
	/**
	 * 仅当同面板另一字段的当前取值落在 values 内才显示本字段。
	 * 用于「错误码/错误信息只在失败类状态下有意义」这类条件字段，避免展示无效筛选。
	 */
	visibleWhen?: { key: string; values: readonly string[] };
}

/** 已生效的筛选条件，用于表头激活态、筛选标签与查询参数。 */
export interface UiTableActiveFilter {
	key: string;
	label: string;
	value: string;
	/** 标签中展示的文本；枚举显示友好名称，ID 显示原值。 */
	text: string;
	match: UiTableFilterMatch;
	/** 选中后沿用候选图标标识。 */
	iconKey?: string;
}

/** 读取字段声明的默认匹配方式：文本默认包含，枚举和远程候选项默认等值。 */
export function defaultFilterMatch(field: UiTableFilterField): UiTableFilterMatch {
	return field.control.kind === "text" ? (field.control.match ?? "fuzzy") : "exact";
}

/** 把筛选字段转换成已生效条件；空值表示清除该字段。 */
export function toActiveFilter(field: UiTableFilterField, value: string, text = ""): UiTableActiveFilter {
	const trimmed = value.trim();
	return {
		key: field.key,
		label: field.label,
		value: trimmed,
		text: trimmed ? text || trimmed : "",
		match: defaultFilterMatch(field),
	};
}
