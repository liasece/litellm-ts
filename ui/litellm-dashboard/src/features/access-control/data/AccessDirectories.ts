import { t } from "@/features/platform/i18n/Locale";
import { accessData } from "./AccessData";
import { createAccessResource } from "./AccessResource";
import type { AccessRecord, AccessUser, AccessTeam, AccessOrganization, PageResult } from "../support/AccessModels";

type TimeRange = { key: string; after: string; before: string } | null;
interface DirectoryQuery {
	page: number;
	pageSize: number;
	timeRange: TimeRange;
}

function windowParams(range: TimeRange) {
	return {
		created_after: range?.key === "created_at" ? range.after || undefined : undefined,
		created_before: range?.key === "created_at" ? range.before || undefined : undefined,
		updated_after: range?.key === "updated_at" ? range.after || undefined : undefined,
		updated_before: range?.key === "updated_at" ? range.before || undefined : undefined,
	};
}

export function memberSearchData() {
	const result = createAccessResource<AccessUser[]>();
	function search(field: "user_id" | "user_email", term: string) {
		const params = field === "user_id" ? { user_ids: term } : { user_email: term };
		return result.read(
			async (signal) => (await accessData.users({ ...params, page: 1, page_size: 20 }, signal)).rows,
			() => t("Failed to fetch users"),
		);
	}
	return { ...result.view, search };
}

interface UserQuery extends DirectoryQuery {
	filters: { email: string; user_id: string; user_role: string; sso_user_id: string; team: string; sort_by: string; sort_order: string };
}
export function usersData() {
	const result = createAccessResource<PageResult<AccessUser>>(true);
	function load(request: UserQuery, organizations: readonly string[] | null) {
		if (organizations === null) {
			result.clear();
			return Promise.resolve();
		}
		const filter = request.filters;
		return result.read(
			(signal) =>
				accessData.users(
					{
						page: request.page,
						page_size: request.pageSize,
						user_ids: filter.user_id,
						user_email: filter.email,
						role: filter.user_role,
						team: filter.team,
						sso_user_ids: filter.sso_user_id,
						sort_by: filter.sort_by,
						sort_order: filter.sort_order,
						organization_ids: organizations.join(","),
						...windowParams(request.timeRange),
					},
					signal,
				),
			() => t("Failed to load users"),
		);
	}
	function remove(id: string) {
		return result.write(() => accessData.deleteUsers([id]), t("User deleted successfully"));
	}
	return { ...result.view, load, remove };
}

export interface TeamScope {
	authorized: boolean;
	userId?: string;
	role: string;
	organizationId?: string | null;
	pageSize: number;
}
function teamUser(scope: Pick<TeamScope, "userId" | "role">) {
	return scope.role === "Admin" || scope.role === "Admin Viewer" ? undefined : scope.userId;
}
export function teamSelectionData() {
	const result = createAccessResource<PageResult<AccessTeam>>();
	function load(scope: TeamScope, query: string, next: number) {
		if (!scope.authorized || !scope.userId) {
			result.clear();
			return Promise.resolve();
		}
		const previous = next === 1 ? [] : (result.data.value?.rows ?? []);
		return result.read(
			async (signal) => {
				const page = await accessData.teams(
					{
						organization_id: scope.organizationId,
						team_alias: query || undefined,
						user_id: teamUser(scope),
						page: next,
						page_size: scope.pageSize,
					},
					signal,
				);
				const rows = new Map([...previous, ...page.rows].map((team) => [team.team_id, team]));
				return { ...page, rows: [...rows.values()] };
			},
			() => t("Failed to fetch teams"),
		);
	}
	return { ...result.view, load };
}

interface TeamQuery extends DirectoryQuery {
	organizationId: string;
	query: string;
	sortBy: string;
	sortOrder: string;
}
export function teamsData(role: string, userId: string) {
	const result = createAccessResource<PageResult<AccessTeam>>(true);
	function load(request: TeamQuery) {
		return result.read(
			(signal) =>
				accessData.teams(
					{
						page: request.page,
						page_size: request.pageSize,
						organization_id: request.organizationId,
						team_alias: request.query,
						user_id: teamUser({ role, userId }),
						sort_by: request.sortBy,
						sort_order: request.sortOrder,
						...windowParams(request.timeRange),
					},
					signal,
				),
			() => t("Failed to load teams"),
		);
	}
	function create(payload: AccessRecord) {
		return result.write(() => accessData.createTeam(payload), "Team created");
	}
	function remove(id: string) {
		return result.write(() => accessData.deleteTeam(id), t("Team deleted successfully"));
	}
	return { ...result.view, load, create, remove };
}
export function organizationsData() {
	const result = createAccessResource<AccessOrganization[]>(true);
	function load(filters: { id: string; alias: string }) {
		return result.read(
			(signal) => accessData.organizations({ org_id: filters.id, org_alias: filters.alias }, signal),
			() => t("Failed to load data"),
		);
	}
	function create(payload: AccessRecord) {
		return result.write(() => accessData.createOrganization(payload), t("Organization created successfully"));
	}
	function remove(id: string) {
		return result.write(() => accessData.deleteOrganization(id), t("Organization deleted successfully"));
	}
	return { ...result.view, load, create, remove };
}
