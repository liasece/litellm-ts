/** 筛选面板中的一个候选值。 */
export interface UiTableFilterChoice {
	value: string;
	label: string;
	description?: string;
	/** 图标标识由调用方提供，样式由应用装配的渲染器决定。 */
	iconKey?: string;
}

/** 远程筛选：输入关键字后向调用方请求候选值。 */
export interface UiTableFilterRemoteControl {
	kind: "remote";
	placeholder?: string;
	search: (
		term: string,
		page: number,
		signal: AbortSignal,
	) => Promise<readonly UiTableFilterChoice[] | { options: readonly UiTableFilterChoice[]; hasMore: boolean }>;
	initialOptions?: readonly UiTableFilterChoice[];
	/** 允许同时选中多个值；提交时每个值各占一条筛选条件。 */
	multiple?: boolean;
}
