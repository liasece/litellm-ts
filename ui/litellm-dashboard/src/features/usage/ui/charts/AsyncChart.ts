import { defineAsyncComponent, h } from "vue";
import { t } from "@/features/platform/i18n/Locale";
import UiSpinner from "../../../platform/ui/UiSpinner.vue";

// Fetch the renderer alongside activity data. The quota section needs neither.
export const loadChartEngine = () => import("./ChartEngine");
export default defineAsyncComponent({
	loader: loadChartEngine,
	loadingComponent: UiSpinner,
	errorComponent: () => h("span", { role: "alert" }, t("Failed to load chart. Reload the page to retry.")),
});
