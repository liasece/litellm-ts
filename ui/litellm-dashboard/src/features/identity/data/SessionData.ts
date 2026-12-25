import { t } from "@/features/platform/i18n/Locale";
import { reactive } from "vue";
import { HttpApiError } from "../../platform/support/HttpApiErrorSupport";
import { identityService, type IdentityService } from "./IdentityService";
import { endDataSession } from "../../gateway/data/SessionScope";
import { cancelled } from "../../platform/data/QueryScope";
import type { LoginOptions, UiConfig, WebUiSessionInfo } from "../support/IdentityModels";

export const WEBUI_SESSION_KEEPALIVE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SELECTED_WORKER_KEY = "litellm_selected_worker_id";

export interface AuthenticationState {
	session: WebUiSessionInfo | null;
	scopeRevision: number;
	config: UiConfig | null;
	loading: boolean;
	pending: boolean;
	error: string | null;
	initialized: boolean;
	selectedWorkerId: string | null;
}

function readSelectedWorker(): string | null {
	try {
		return typeof window === "undefined" ? null : window.localStorage.getItem(SELECTED_WORKER_KEY);
	} catch {
		return null;
	}
}

export function createSessionData(service: IdentityService = identityService) {
	const state = reactive<AuthenticationState>({
		session: null,
		scopeRevision: 0,
		config: null,
		loading: true,
		pending: false,
		error: null,
		initialized: false,
		selectedWorkerId: readSelectedWorker(),
	});
	let generation = 0;
	let initialization: Promise<void> | null = null;
	let keepalive: ReturnType<typeof setInterval> | null = null;
	let keepaliveRequest: Promise<void> | null = null;
	let lastKeepaliveAt = 0;
	let disposed = false;

	function acceptSession(session: WebUiSessionInfo | null, force = false) {
		const previous = state.session;
		if (
			force ||
			previous?.user_id !== session?.user_id ||
			previous?.user_role !== session?.user_role ||
			previous?.server_root_path !== session?.server_root_path ||
			previous?.can_create_key !== session?.can_create_key ||
			previous?.can_modify_keys !== session?.can_modify_keys ||
			previous?.premium_user !== session?.premium_user ||
			previous?.disabled_non_admin_personal_key_creation !== session?.disabled_non_admin_personal_key_creation
		) {
			endDataSession();
			state.scopeRevision++;
		}
		state.session = session;
	}
	function stopKeepalive(): void {
		if (keepalive !== null) clearInterval(keepalive);
		keepalive = null;
		keepaliveRequest = null;
		if (typeof window !== "undefined") window.removeEventListener("focus", wake);
		if (typeof document !== "undefined") document.removeEventListener("visibilitychange", wake);
	}
	function runKeepalive(): Promise<void> {
		if (keepaliveRequest) return keepaliveRequest;
		const current = generation;
		lastKeepaliveAt = Date.now();
		const request = service
			.loadSession()
			.then((session) => {
				if (!disposed && generation === current) acceptSession(session);
			})
			.catch((error: unknown) => {
				if (!disposed && generation === current && error instanceof HttpApiError && [401, 403].includes(error.status)) {
					acceptSession(null, true);
					stopKeepalive();
				}
			})
			.finally(() => {
				if (keepaliveRequest === request) keepaliveRequest = null;
			});
		keepaliveRequest = request;
		return request;
	}
	function wake(): void {
		if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
		if (Date.now() - lastKeepaliveAt >= WEBUI_SESSION_KEEPALIVE_INTERVAL_MS) void runKeepalive();
	}
	function startKeepalive(): void {
		if (keepalive !== null || typeof window === "undefined" || !state.session) return;
		lastKeepaliveAt = Date.now();
		keepalive = setInterval(() => void runKeepalive(), WEBUI_SESSION_KEEPALIVE_INTERVAL_MS);
		window.addEventListener("focus", wake);
		document.addEventListener("visibilitychange", wake);
	}
	function selectWorker(id: string): void {
		const worker = state.config?.workers?.find((item) => item.worker_id === id);
		if (!worker || !service.switchWorker(worker.url)) return;
		state.selectedWorkerId = id;
		generation++;
		state.pending = false;
		state.loading = false;
		acceptSession(null, true);
		stopKeepalive();
		try {
			window.localStorage.setItem(SELECTED_WORKER_KEY, id);
		} catch {
			/* Storage can be unavailable. */
		}
	}
	function disconnectWorker(): void {
		state.selectedWorkerId = null;
		generation++;
		state.pending = false;
		state.loading = false;
		acceptSession(null, true);
		service.switchWorker(null);
		stopKeepalive();
		try {
			window.localStorage.removeItem(SELECTED_WORKER_KEY);
		} catch {
			/* Storage can be unavailable. */
		}
	}

	async function initialize(): Promise<void> {
		if (initialization) return initialization;
		if (state.initialized) return;
		const current = ++generation;
		state.loading = true;
		initialization = (async () => {
			try {
				const config = await service.loadConfig();
				if (disposed || generation !== current) return;
				state.config = config;
				const worker = config.workers?.find((item) => item.worker_id === state.selectedWorkerId);
				if (worker) service.switchWorker(worker.url);
				if (!config.admin_ui_disabled) {
					try {
						const session = await service.loadSession();
						if (!disposed && generation === current) {
							acceptSession(session);
							startKeepalive();
						}
					} catch (error: unknown) {
						if (!disposed && generation === current) {
							acceptSession(null, true);
							if (!(error instanceof HttpApiError && [401, 403].includes(error.status))) {
								state.error = error instanceof Error ? error.message : t("Failed to load session");
							}
						}
					}
				}
			} catch (error: unknown) {
				if (!disposed && generation === current)
					state.error = error instanceof Error ? error.message : t("Failed to load configuration");
			} finally {
				if (!disposed && generation === current) {
					state.loading = false;
					state.initialized = true;
				}
				initialization = null;
			}
		})();
		return initialization;
	}
	async function login(username: string, password: string, options: LoginOptions = {}) {
		if (options.workerId) selectWorker(options.workerId);
		const current = ++generation;
		stopKeepalive();
		acceptSession(null, true);
		state.pending = true;
		state.error = null;
		try {
			const result = await service.login(username, password, options);
			if (disposed || current !== generation) throw cancelled();
			const session = await service.loadSession();
			if (!disposed && generation === current) {
				acceptSession(session);
				startKeepalive();
			}
			if (disposed || current !== generation) throw cancelled();
			return result;
		} catch (error: unknown) {
			if (!disposed && generation === current) {
				state.error = error instanceof Error ? error.message : t("Failed to login");
				if (options.workerId) service.switchWorker(null);
			}
			throw error;
		} finally {
			if (!disposed && generation === current) state.pending = false;
		}
	}
	async function refreshSession(): Promise<void> {
		const current = ++generation;
		stopKeepalive();
		state.pending = false;
		let session: WebUiSessionInfo;
		try {
			session = await service.loadSession();
		} catch (error) {
			if (!disposed && generation === current) {
				if (error instanceof HttpApiError && [401, 403].includes(error.status)) acceptSession(null, true);
				else startKeepalive();
			}
			throw error;
		}
		if (!disposed && generation === current) {
			acceptSession(session);
			startKeepalive();
		}
	}
	async function logout(): Promise<void> {
		const current = ++generation;
		stopKeepalive();
		state.loading = false;
		state.pending = false;
		state.initialized = true;
		acceptSession(null, true);
		try {
			await service.logout();
		} catch (error) {
			if (!disposed && generation === current) {
				try {
					await refreshSession();
				} catch {
					/* 保持未授权，直到服务端重新确认。 */
				}
			}
			throw error;
		}
	}
	function dispose(): void {
		disposed = true;
		generation++;
		acceptSession(null, true);
		state.loading = false;
		state.pending = false;
		stopKeepalive();
	}

	return {
		state,
		initialize,
		login,
		logout,
		refreshSession,
		selectWorker,
		disconnectWorker,
		dispose,
	};
}
