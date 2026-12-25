import { computed, reactive } from "vue";
import { memberSearchData } from "../data/AccessDirectories";
import type { AccessMember } from "../support/AccessModels";

type SearchField = "user_email" | "user_id";

export function createMemberEditorStore() {
	const results = memberSearchData();
	const state = reactive({
		draft: { role: "user" } as AccessMember,
		options: computed(() => results.data.value ?? []),
		field: "user_email" as SearchField,
		loading: results.status.loading,
		error: results.status.error,
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;
	function cancel() {
		clearTimeout(timer);
		timer = undefined;
		results.clear();
	}
	function reset(member?: AccessMember, role = "user") {
		cancel();
		state.field = "user_email";
		state.draft = member ? { ...member } : { role };
	}
	function search(text: string, field: SearchField) {
		if (disposed) return;
		cancel();
		state.field = field;
		state.draft = { ...state.draft, user_id: null, user_email: null };
		const term = text.trim();
		if (!term) return;
		timer = setTimeout(() => {
			timer = undefined;
			void results.search(field, term);
		}, 300);
	}
	function select(value: unknown) {
		// 邮箱和 ID 标识同一个成员；任何一处清空都不能保留另一个字段的旧身份。
		const user = state.options.find((row) => row.user_id === value);
		if (value != null && !user) return;
		cancel();
		state.draft = { ...state.draft, user_id: user?.user_id ?? null, user_email: user?.user_email ?? null };
	}
	function dispose() {
		disposed = true;
		cancel();
		results.dispose();
	}
	return { state, reset, search, select, dispose };
}
