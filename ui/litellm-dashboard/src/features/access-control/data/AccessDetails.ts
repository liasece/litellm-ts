import { t } from "@/features/platform/i18n/Locale";
import { accessData } from "./AccessData";
import { createAccessResource } from "./AccessResource";
import type { AccessRecord, AccessUser, AccessTeam, AccessOrganization, AccessMember, TeamDetail } from "../support/AccessModels";

export function teamDetailData(id: string) {
	const result = createAccessResource<TeamDetail>(true);
	function refresh() {
		return result.read(
			(signal) => accessData.team(id, signal),
			() => t("Failed to load team information"),
		);
	}
	function save(payload: AccessRecord) {
		return result.write(() => accessData.updateTeam(payload), t("Team settings updated successfully"), refresh);
	}
	function addMember(member: AccessMember) {
		return result.write(() => accessData.addTeamMember(id, member), t("Team member added successfully"), refresh);
	}
	function removeMember(member: AccessMember) {
		return result.write(() => accessData.deleteTeamMember(id, member), t("Team member removed successfully"), refresh);
	}
	return { ...result.view, refresh, save, addMember, removeMember };
}

export function organizationDetailData(id: string) {
	const result = createAccessResource<AccessOrganization>(true);
	function refresh() {
		return result.read(
			(signal) => accessData.organization(id, signal),
			() => t("Failed to load organization information"),
		);
	}
	function save(payload: AccessRecord) {
		return result.write(() => accessData.updateOrganization(payload), t("Organization settings updated successfully"), refresh);
	}
	function addMember(member: AccessMember) {
		return result.write(() => accessData.addOrganizationMember(id, member), t("Organization member added successfully"), refresh);
	}
	function removeMember(userId: string) {
		return result.write(() => accessData.deleteOrganizationMember(id, userId), t("Organization member deleted successfully"), refresh);
	}
	return { ...result.view, refresh, save, addMember, removeMember };
}

export function userDetailData(id: string) {
	const profile = createAccessResource<{ user: AccessUser; teams: AccessTeam[] }>(true);
	const choices = createAccessResource<AccessTeam[]>();
	function refresh() {
		return profile.read(
			async (signal) => {
				const user = await accessData.user(id, signal);
				signal.throwIfAborted();
				const details = await Promise.all(
					(user.teams ?? []).map(async (teamId): Promise<AccessTeam> => {
						try {
							return (await accessData.team(teamId, signal)).team_info;
						} catch {
							signal.throwIfAborted();
							return { team_id: teamId, models: [], keys: [], members_with_roles: [] };
						}
					}),
				);
				return { user, teams: details };
			},
			() => t("Failed to fetch user data"),
		);
	}
	function loadTeams() {
		choices.clear();
		return choices.read(
			(signal) => accessData.allTeams(signal),
			() => t("Failed to fetch teams"),
		);
	}
	function save(value: AccessRecord) {
		return profile.write(() => accessData.updateUser(value), t("User updated successfully"), refresh);
	}
	function remove() {
		return profile.write(() => accessData.deleteUsers([id]), t("User deleted successfully"));
	}
	function addTeam(teamId: string, role: string) {
		return profile.write(() => accessData.addTeamMember(teamId, { role, user_id: id }), t("User added to team successfully"), refresh);
	}
	function removeTeam(teamId: string) {
		return profile.write(
			() => accessData.deleteTeamMember(teamId, { role: "user", user_id: id }),
			t("User removed from team successfully"),
			refresh,
		);
	}
	function dispose() {
		profile.view.dispose();
		choices.view.dispose();
	}
	return { ...profile.view, choices: choices.view, refresh, loadTeams, save, remove, addTeam, removeTeam, dispose };
}
