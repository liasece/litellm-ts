import { computed, inject, type InjectionKey } from "vue";
import { createSessionData } from "../data/SessionData";
import { formatUserRole } from "../logic/UserRoleLogic";
export { WEBUI_SESSION_KEEPALIVE_INTERVAL_MS, type AuthenticationState } from "../data/SessionData";

export function createAuthenticationStore() {
	const session = createSessionData();
	const { state } = session;
	return {
		...session,
		isAuthorized: computed(() => state.session !== null && !state.config?.admin_ui_disabled),
		userRole: computed(() => (state.session ? formatUserRole(state.session.user_role) : "")),
	};
}
export type AuthenticationStore = ReturnType<typeof createAuthenticationStore>;
export const authenticationStoreKey: InjectionKey<AuthenticationStore> = Symbol("AuthenticationStore");
export function useAuthenticationStore(): AuthenticationStore {
	const store = inject(authenticationStoreKey);
	if (!store) throw new Error("AuthenticationStore is not provided");
	return store;
}
