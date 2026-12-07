import { isProxyAdminRole, isUserTeamAdminForSingleTeam } from "../../identity/logic/UserRoleLogic";
import type { KeyTeam, VirtualKey } from "../support/VirtualKeyModels";

/**
 * 「能不能建 key」和「能不能改一组 key」由服务端算，界面只读 `/auth/session` 的
 * `can_create_key` / `can_modify_keys`。
 *
 * 这里只剩对象级判断：即便总体上能改 key，某一个 key 仍然要对它的团队、归属再核对一次，
 * 与服务端 `assertKeyAccess` 的口径一致。角色名不再参与「能不能建」的判断。
 */
export function canModifyVirtualKey(
	key: VirtualKey,
	role: string,
	userId: string,
	teams: readonly KeyTeam[],
	canModifyKeys: boolean,
): boolean {
	if (!canModifyKeys) return false;
	return (
		isProxyAdminRole(role) ||
		isUserTeamAdminForSingleTeam(teams.find((team) => team.team_id === key.team_id)?.members_with_roles ?? null, userId) ||
		(Boolean(userId) && key.user_id === userId)
	);
}
