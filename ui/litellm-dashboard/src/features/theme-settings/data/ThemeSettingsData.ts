import { requestJson } from "../../gateway/data/Requests";
export const themeSettingsApi = {
	save: (logo: string, favicon: string) =>
		requestJson("/update/ui_theme_settings", {
			method: "PATCH",
			body: JSON.stringify({ logo_url: logo || null, favicon_url: favicon || null }),
		}),
};
