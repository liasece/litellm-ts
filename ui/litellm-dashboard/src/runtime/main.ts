import { createApp, defineAsyncComponent, h } from "vue";
import { filterLabelKey } from "../features/platform/support/UiTableFilterModels";
import "../features/content/ui/PrivacyPlaceholderStyles.css";
import ApplicationRoot from "../features/application/ui/ApplicationRoot.vue";
import { applicationRouter } from "../features/application/runtime/ApplicationRouter";
import "../features/platform/ui/styles/index.css";

const ModelName = defineAsyncComponent(() => import("../features/providers/ui/ModelNameComponent.vue"));
createApp(ApplicationRoot)
	.provide(filterLabelKey, ({ icon, text }) => h(ModelName, { model: icon, name: text, size: 14, truncate: true, title: text }))
	.use(applicationRouter)
	.mount("#app");
