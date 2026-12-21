import { ref } from "vue";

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

export function useNavigationPreferences() {
	const desktopCollapsed = ref(read(collapsedKey) === "true");
	function toggleSidebar() {
		desktopCollapsed.value = !desktopCollapsed.value;
		save(collapsedKey, String(desktopCollapsed.value));
	}
	return { desktopCollapsed, toggleSidebar };
}
