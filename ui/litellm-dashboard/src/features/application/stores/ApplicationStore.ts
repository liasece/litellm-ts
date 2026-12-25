import { t } from "@/features/platform/i18n/Locale";
import { computed, inject, reactive, type InjectionKey } from "vue";
import { applicationApi } from "../data/ApplicationData";
import type { ShellOrganization, ShellSettings, ShellTeam, ShellTheme } from "../support/ApplicationModels";

export function createApplicationStore() {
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
			const theme = await applicationApi.theme();
			if (current !== themeGeneration) return;
			state.theme = theme;
			state.themeStatus = "ready";
		} catch {
			if (current === themeGeneration) state.themeStatus = "error";
		}
	}
	async function initialize(): Promise<void> {
		const current = ++generation;
		state.loading = true;
		const results = await Promise.allSettled([
			applicationApi.settings(),
			applicationApi.organizations(),
			applicationApi.teams(),
			applicationApi.proxySettings(),
		]);
		if (generation !== current) return;
		const [settings, organizations, teams, proxy] = results;
		if (settings.status === "fulfilled") state.settings = settings.value;
		if (organizations.status === "fulfilled") state.organizations = organizations.value;
		if (teams.status === "fulfilled") state.teams = teams.value;
		if (proxy.status === "fulfilled") state.proxySettings = proxy.value;
		state.errors = results
			.filter((result): result is PromiseRejectedResult => result.status === "rejected")
			.map((result) => (result.reason instanceof Error ? result.reason.message : t("Failed to load dashboard settings")));
		state.loading = false;
	}
	function clear(): void {
		generation++;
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
	return { state, displayedTheme, loadTheme, initialize, clear };
}
export type ApplicationStore = ReturnType<typeof createApplicationStore>;
export const applicationStoreKey: InjectionKey<ApplicationStore> = Symbol("application");
export function useApplicationStore(): ApplicationStore {
	const store = inject(applicationStoreKey);
	if (!store) throw new Error("ApplicationStore is unavailable");
	return store;
}
