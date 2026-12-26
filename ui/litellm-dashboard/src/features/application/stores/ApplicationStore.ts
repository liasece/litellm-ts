import { t } from "@/features/platform/i18n/Locale";
import { computed, inject, reactive, type InjectionKey } from "vue";
import { applicationApi } from "../data/ApplicationData";
import type { ShellOrganization, ShellSettings, ShellTeam, ShellTheme } from "../support/ApplicationModels";

export function createApplicationStore(api = applicationApi) {
	const state = reactive({
		settings: {} as ShellSettings,
		organizations: [] as ShellOrganization[],
		teams: [] as ShellTeam[],
		themePreview: null as ShellTheme | null,
		themeStatus: "idle" as "idle" | "loading" | "ready" | "error",
		theme: {} as ShellTheme,
		proxySettings: {} as Record<string, unknown>,
		loading: false,
		errors: [] as string[],
	});
	let generation = 0,
		themeGeneration = 0;
	// 登录页、导航和主题表单共用公开主题。草稿只参与预览，不能成为下一次打开设置时的默认值。
	const displayedTheme = computed(() => state.themePreview ?? state.theme);
	async function loadTheme() {
		if (state.themeStatus === "loading") return;
		const current = themeGeneration;
		state.themeStatus = "loading";
		try {
			const theme = await api.theme();
			if (current !== themeGeneration) return;
			state.theme = theme;
			state.themeStatus = "ready";
		} catch {
			if (current === themeGeneration) state.themeStatus = "error";
		}
	}
	// Only log filters and activity reports need the shell's full team directory.
	let teamsRequested = false;
	async function ensureTeams() {
		if (teamsRequested) return;
		teamsRequested = true;
		const current = generation;
		try {
			const teams = await api.teams();
			if (generation === current) state.teams = teams;
		} catch (error) {
			if (generation !== current) return;
			teamsRequested = false;
			state.errors.push(errorMessage(error));
		}
	}
	function errorMessage(error: unknown) {
		return error instanceof Error ? error.message : t("Failed to load dashboard settings");
	}
	async function initialize(): Promise<void> {
		const current = ++generation;
		state.loading = true;
		state.errors = [];
		// Account changes refresh directories already in use. Navigation and API settings
		// can be displayed as soon as each response arrives, even on a slow directory.
		const refreshTeams = teamsRequested;
		teamsRequested = false;
		const results = await Promise.allSettled([
			api.settings().then((settings) => {
				if (generation === current) state.settings = settings;
			}),
			api.organizations().then((organizations) => {
				if (generation === current) state.organizations = organizations;
			}),
			api.proxySettings().then((proxy) => {
				if (generation === current) state.proxySettings = proxy;
			}),
			refreshTeams && ensureTeams(),
		]);
		if (generation !== current) return;
		for (const result of results) if (result.status === "rejected") state.errors.push(errorMessage(result.reason));
		state.loading = false;
	}
	function clear(): void {
		generation++;
		teamsRequested = false;
		themeGeneration++;
		state.themePreview = null;
		state.theme = {};
		state.themeStatus = "idle";
		state.organizations = [];
		state.teams = [];
		state.settings = {};
		state.proxySettings = {};
		state.errors = [];
		state.loading = false;
	}
	return { state, displayedTheme, loadTheme, initialize, ensureTeams, clear };
}
export type ApplicationStore = ReturnType<typeof createApplicationStore>;
export const applicationStoreKey: InjectionKey<ApplicationStore> = Symbol("application");
export function useApplicationStore(): ApplicationStore {
	const store = inject(applicationStoreKey);
	if (!store) throw new Error("ApplicationStore is unavailable");
	return store;
}
