import { sessionSignal } from "../../gateway/data/SessionScope";
import { getApiBaseUrl } from "../../platform/support/ApiEnvironmentSupport";
import type { WebUiSessionInfo } from "../../identity/support/IdentityModels";
import type { PlaygroundStorage } from "../logic/PlaygroundStorageLogic";

/** Unscoped legacy keys lack an owner. Leave them untouched, never infer ownership on first sign-in. */
export function createPlaygroundSessionData(session: WebUiSessionInfo | null, onEnd: () => void) {
	const owner = sessionSignal();
	owner.addEventListener("abort", onEnd, { once: true });
	function storage(type: "sessionStorage" | "localStorage"): PlaygroundStorage | undefined {
		if (!session?.user_id || typeof window === "undefined") return;
		try {
			const store = window[type];
			const prefix =
				"litellm.playground." +
				JSON.stringify([
					getApiBaseUrl(),
					session.server_root_path,
					session.user_id,
					session.user_role,
					session.can_create_key,
					session.can_modify_keys,
					session.disabled_non_admin_personal_key_creation,
					session.premium_user,
				]) +
				".";
			return {
				getItem: (key) => store.getItem(prefix + key),
				setItem: (key, value) => store.setItem(prefix + key, value),
				removeItem: (key) => store.removeItem(prefix + key),
			};
		} catch {
			return;
		}
	}
	return { local: storage("localStorage"), tab: storage("sessionStorage"), dispose: () => owner.removeEventListener("abort", onEnd) };
}
