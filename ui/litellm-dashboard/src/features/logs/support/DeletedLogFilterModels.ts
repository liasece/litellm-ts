export interface DeletedKeyFilters extends Record<string, string> {
	key_hash: string;
	key_alias: string;
	team_id: string;
	user_id: string;
	created_after: string;
	created_before: string;
	deleted_after: string;
	deleted_before: string;
}

export function createEmptyDeletedKeyFilters(): DeletedKeyFilters {
	return {
		key_hash: "",
		key_alias: "",
		team_id: "",
		user_id: "",
		created_after: "",
		created_before: "",
		deleted_after: "",
		deleted_before: "",
	};
}
