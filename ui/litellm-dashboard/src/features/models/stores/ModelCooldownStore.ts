import { onScopeDispose, reactive, watch, type InjectionKey, type Ref } from "vue";
import notification from "../../notifications/logic/NotificationManager";
import { t } from "../../platform/i18n/Locale";
import { createRefreshScheduler } from "../../platform/logic/RefreshSchedulerLogic";
import { HttpApiError } from "../../platform/support/HttpApiErrorSupport";
import { createModelCooldownData } from "../data/ModelCooldownData";
import type { ModelCooldown } from "../support/ModelModels";

export const modelCooldownKey: InjectionKey<ReturnType<typeof useModelCooldowns>> = Symbol("model-cooldowns");

export function useModelCooldowns(allowed: Ref<boolean>, showRoutes: Ref<boolean>, refreshModels: () => Promise<void>) {
	const data = createModelCooldownData();
	let disposed = false;
	onScopeDispose(() => {
		disposed = true;
	});
	const pending = reactive(new Set<string>());
	const scheduler = createRefreshScheduler(data.refresh, 5_000);
	watch(
		showRoutes,
		(active, _, cleanup) => {
			if (!active) return;
			void data.refresh().catch(() => undefined);
			scheduler.start();
			document.addEventListener("visibilitychange", scheduler.wake);
			cleanup(() => {
				document.removeEventListener("visibilitychange", scheduler.wake);
				scheduler.stop();
				data.reset();
			});
		},
		{ immediate: true },
	);
	async function clear(cooldown: ModelCooldown) {
		const id = cooldown.deployment_id;
		if (!allowed.value || pending.has(id)) return;
		pending.add(id);
		try {
			await data.clear(cooldown);
		} catch (error) {
			if (disposed || (error instanceof DOMException && error.name === "AbortError")) return;
			notification.error(
				error instanceof HttpApiError && error.status === 409
					? t("This cooldown has changed or expired.")
					: t("Failed to clear cooldown"),
			);
		} finally {
			// 另一个管理员可能已经操作过。无论是否冲突，都重新读取，避免隐藏新一轮冷却。
			if (!disposed) await Promise.allSettled([refreshModels(), showRoutes.value ? data.refresh() : undefined]);
			pending.delete(id);
		}
	}
	return { allowed, pending, clear, routes: data.routes };
}
