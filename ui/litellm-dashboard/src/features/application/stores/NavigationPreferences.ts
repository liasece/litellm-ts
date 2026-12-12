import { ref } from "vue";

const favoritesKey = "litellm.dashboard.favorites";
const collapsedKey = "litellm.dashboard.sidebarCollapsed";

function read(key: string) {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
}

function save(key: string, value: string) {
	try {
		window.localStorage.setItem(key, value);
	} catch {
		// Private browsing can disable storage. Keep the change for this shell's lifetime.
	}
}

function initialFavorites(): string[] {
	const saved = read(favoritesKey);
	if (saved) {
		try {
			const pages: unknown = JSON.parse(saved);
			if (Array.isArray(pages) && pages.every((page) => typeof page === "string")) return [...new Set<string>(pages)];
		} catch {
			// Ignore invalid preferences without discarding unrelated local data.
		}
	}
	return ["logs", "models", "api-keys"];
}

export function useNavigationPreferences() {
	const favorites = ref(initialFavorites());
	const desktopCollapsed = ref(read(collapsedKey) === "true");
	function toggleFavorite(page: string) {
		const ids = favorites.value;
		favorites.value = ids.includes(page) ? ids.filter((id) => id !== page) : [...ids, page];
		save(favoritesKey, JSON.stringify(favorites.value));
	}
	function toggleSidebar() {
		desktopCollapsed.value = !desktopCollapsed.value;
		save(collapsedKey, String(desktopCollapsed.value));
	}
	return { favorites, desktopCollapsed, toggleFavorite, toggleSidebar };
}
