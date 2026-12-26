<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiHeroIcon from "../../platform/ui/UiHeroIcon.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import ModelAliasEditorForm from "./ModelAliasEditorFormComponent.vue";
import ModelAliasMergeDialog from "./ModelAliasMergeDialogComponent.vue";
import ModelAliasTransferDialog from "./ModelAliasTransferDialogComponent.vue";
import { groupByModelFamily } from "../../providers/logic/ModelFamilyGrouping";
import ModelFamilyLabel from "../../providers/ui/ModelFamilyLabelComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { modelsApi } from "../data/ModelsData";
import { modelRecord, type ModelCatalog } from "../support/ModelModels";
import { objectAlias, resolveAliasPath } from "../logic/AliasResolutionLogic";
import { aliasTargetDisplay } from "../logic/AliasTargetDisplayLogic";
import {
	aliasDraft,
	aliasDraftError,
	aliasDraftTargets,
	aliasEditorRouterSettings,
	mergeAliasDraft,
	type ModelAliasDraft,
} from "../logic/ModelAliasDraftLogic";
import {
	expandModelGroupAliases,
	getModelGroupAliasAllocation,
	getModelGroupAliasExtraNames,
	getModelGroupAliasRecurse,
	validateModelGroupAliases,
	type ModelGroupAliases,
	type ModelGroupAliasAllocation,
	type ModelGroupAliasValue,
} from "../logic/ModelGroupAliasLogic";
import { aliasFamily } from "../logic/ModelAliasFamilyLogic";
import {
	aliasRecordFor,
	mergeAliasName,
	mergeCandidates,
	promoteAliasName,
	splitAliasName,
	transferAliasName,
	transferCandidates,
	type AliasMergeCandidate,
	type AliasMergeOptions,
	type AliasTransferCandidate,
} from "../logic/ModelAliasGroupingLogic";
import notification from "../../notifications/logic/NotificationManager";
const props = defineProps<{ catalog: ModelCatalog }>();
const emit = defineEmits<{ changed: [aliases: ModelGroupAliases] }>();
/** 列表里只展示非默认分配规则，避免每一行都挂一个「Ordered」标签。 */
const allocationLabels: Record<ModelGroupAliasAllocation, string> = {
	get ordered() {
		return t("Ordered");
	},
	get balanced() {
		return t("Balanced");
	},
	get "least-recently-used"() {
		return t("Least recently used");
	},
};
const allocationHints: Record<ModelGroupAliasAllocation, string> = {
	get ordered() {
		return t("The first target serves every session.");
	},
	get balanced() {
		return t("New sessions take turns across targets; each session keeps its target.");
	},
	get "least-recently-used"() {
		return t("New sessions go to the target that has served least recently.");
	},
};
interface Draft extends ModelAliasDraft {
	originalName: string | null;
	originalValue?: ModelGroupAliasValue;
}
interface Health {
	status: "none" | "checking" | "healthy" | "unhealthy";
	resolvedModel?: string;
	error?: string;
}
/**
 * 并排组里一个目标的解析结果。
 *
 * 只保留列表要展示的部分：分摊规则下没有唯一落点，所以不需要记录级的 `resolvedModel`，
 * 健康也仍由 Health 列按别名汇总，这里不重复一份。
 */
interface ParallelTarget {
	target: string;
	/** 该目标经别名链走到部署的链路，不含目标自己；目标就是部署时为空数组。 */
	path: string[];
	reachable: boolean;
	error?: string;
}
const aliases = ref<ModelGroupAliases>(modelRecord(props.catalog.router.model_group_alias) as ModelGroupAliases),
	editor = ref<Draft | null>(null),
	/** 打开编辑器时拉到的实时 router_settings，用于读回退链与保存时合并；目录副本可能已过期。 */
	routerSettings = ref<Record<string, unknown>>(props.catalog.router),
	mergeEditor = ref<{
		name: string;
		candidates: AliasMergeCandidate[];
		sourceNames: string[];
		remainingNames: string[];
		willRekey: boolean;
	} | null>(null),
	transferEditor = ref<{
		name: string;
		candidates: AliasTransferCandidate[];
		sourceNames: string[];
		remainingNames: string[];
		willRekey: boolean;
	} | null>(null),
	deleteEditor = ref<{ name: string; names: string[] } | null>(null),
	formError = ref(""),
	mergeError = ref(""),
	transferError = ref(""),
	deleteError = ref(""),
	saving = ref(false),
	checking = ref(false),
	modelOptions = ref<{ model_name: string; type: string }[]>([]),
	modelOverrides = ref<Record<string, string>>({}),
	modelOverridesReady = ref(false),
	health = ref<Record<string, Health>>({}),
	now = ref(new Date());
let disposed = false,
	timer: ReturnType<typeof setTimeout> | undefined;
const names = computed(() => new Set(modelOptions.value.filter((option) => option.type === "model").map((option) => option.model_name)));
/** 运行时视角的扁平表：附加名字也能解析、也能作为目标。 */
const expandedAliases = computed(() => expandModelGroupAliases(aliases.value));
/**
 * 直接跳转合并的附加数据。
 *
 * Model Override 会在 alias 展开前强制换组；不知道目标有没有 override 就不能判断
 * 压平后行为是否不变。因此 override 映射没加载完成时只提供严格等价候选。
 */
const mergeOptions = computed<AliasMergeOptions>(() => ({
	routerSettings: props.catalog.router,
	...(modelOverridesReady.value ? { modelOverrides: modelOverrides.value } : {}),
}));
/** 每个名字当前能合并到的目标数量（等价记录或安全直连目标，任一方向）；合并按钮只在有候选时出现。 */
const mergeCandidateCounts = computed(() => {
	const counts: Record<string, number> = {};
	for (const name of Object.keys(expandedAliases.value)) {
		counts[name] = mergeCandidates(aliases.value, name, mergeOptions.value).length;
	}
	return counts;
});
/** 每个名字能转移到的其它记录数量；只要还有别的 alias 就允许转移。 */
const transferCandidateCounts = computed(() => {
	const counts: Record<string, number> = {};
	for (const name of Object.keys(expandedAliases.value)) {
		counts[name] = transferCandidates(aliases.value, name).length;
	}
	return counts;
});
/** 别名按品牌家族成组排布：名称认不出品牌时沿目标链识别；仍认不出或多家族的排在最前。 */
const aliasGroups = computed(() =>
	groupByModelFamily(
		Object.entries(aliases.value).map(([name, value]) => ({ name, value })),
		(entry) => aliasFamily(aliases.value, entry.name),
	),
);
const resolutions = computed(() =>
	Object.fromEntries(Object.keys(aliases.value).map((name) => [name, resolveAliasPath(name, aliases.value, names.value, now.value)])),
);
/**
 * 并排组里逐个目标的解析结果。
 *
 * `resolutions` 只沿首个目标走到底，因为有序别名的主目标就是首项。分摊规则没有主目标，
 * 每个目标都可能真正服务请求，所以逐个解析：目标是另一个别名时带出它到部署的链路，
 * 断链的目标标红，否则读者会以为整组都可用。
 */
const parallelResolutions = computed(() => {
	const result: Record<string, ParallelTarget[]> = {};
	for (const [name, value] of Object.entries(aliases.value)) {
		const display = displayTargets(value);
		if (!display.parallel) continue;
		result[name] = display.targets.map((target) => {
			const resolution = resolveAliasPath(target, aliases.value, names.value, now.value);
			return { target: target, path: resolution.path.slice(1), reachable: resolution.reachable, error: resolution.error };
		});
	}
	return result;
});
const scheduled = computed(() => Object.values(aliases.value).some((value) => objectAlias(value)?.schedule?.length));
const targetOptions = computed(() => {
	const values = new Set(modelOptions.value.map((option) => option.model_name));
	for (const [name, value] of Object.entries(aliases.value)) {
		values.add(name);
		for (const extra of getModelGroupAliasExtraNames(value)) values.add(extra);
		const config = objectAlias(value);
		for (const target of config?.targets ??
			(config
				? [config.model, ...(config.schedule ?? []).map((window) => window.model)]
				: typeof value === "string"
					? [value]
					: (value as string[]))) {
			if (target) values.add(target);
		}
	}
	return [...values].sort().map((value) => ({ value, label: value }));
});
function checked(name: string): Health {
	const value = health.value[name] ?? { status: "none" },
		resolution = resolutions.value[name];
	const timed = resolution.path.some((node) => objectAlias(expandedAliases.value[node])?.schedule?.length);
	return (value.resolvedModel && value.resolvedModel !== resolution.resolvedModel) || (timed && !value.resolvedModel)
		? { status: "none" }
		: value;
}
/** Declared targets in dispatch order, with blank editor rows removed. */
function aliasTargets(value: ModelGroupAliasValue | undefined): string[] {
	return aliasDraftTargets(value).filter((target) => target.trim().length > 0);
}
/**
 * 这条记录的目标该怎么读。
 *
 * 时段是否配置直接从值上读：列表在整点重算时也要保持同一条记录的读法稳定，
 * 不能因为当前落在哪个窗口里而换一种表达。
 */
function displayTargets(value: ModelGroupAliasValue | undefined) {
	return aliasTargetDisplay(value, aliasTargets(value), Boolean(objectAlias(value)?.schedule?.length));
}
function open(name?: string) {
	const value = name === undefined ? undefined : aliases.value[name];
	formError.value = "";
	// 回退链以别名名为键存在 router_settings.fallbacks，读出来填进草稿供编辑。
	editor.value = { ...aliasDraft(name ?? "", value, routerSettings.value), originalName: name ?? null, originalValue: value };
}
/** 表单只认识草稿字段，编辑时保名的原始名字和值留在这层。 */
function updateDraft(next: ModelAliasDraft) {
	if (editor.value) editor.value = { ...editor.value, ...next };
}
async function persist(updated: ModelGroupAliases): Promise<string | null> {
	return persistRouterSettings({ router_settings: { model_group_alias: updated } });
}
/**
 * 写回 router_settings 并把新别名表同步到本地与父级。
 *
 * 只有别名编辑器这一个入口会带上回退链，其它保存（拆分、合并、转移、删除）只动别名表，
 * 走上面那个只带 model_group_alias 的 persist；这里统一处理校验、本地状态与父级通知。
 * @param body - 要发给 /config/update 的 router_settings 片段
 */
async function persistRouterSettings(body: Record<string, unknown>): Promise<string | null> {
	saving.value = true;
	try {
		const updated = modelRecord(modelRecord(body.router_settings).model_group_alias) as ModelGroupAliases;
		validateModelGroupAliases(updated);
		await modelsApi.saveModelConfiguration(body);
		aliases.value = updated;
		health.value = {};
		now.value = new Date();
		// 父级 catalog 只在页面挂载时取一次；不把新表交回去，切走再切回会读到旧副本。
		emit("changed", updated);
		return null;
	} catch (error) {
		const message = error instanceof Error ? error.message : t("Failed to save aliases");
		formError.value = message;
		notification.error(message);
		return message;
	} finally {
		saving.value = false;
	}
}
async function save(updated: ModelGroupAliases): Promise<boolean> {
	return (await persist(updated)) === null;
}
async function saveEditor() {
	const draft = editor.value;
	if (!draft) return;
	const blocking = aliasDraftError(draft, aliases.value, draft.originalName);
	if (blocking) {
		formError.value = blocking;
		return;
	}
	const updated = mergeAliasDraft(aliases.value, draft, draft.originalName);
	// 别名表和这条别名的回退链在同一次 /config/update 里写回：回退链以别名名为键，
	// 改名时旧键先迁到新键再写入编辑后的链，避免留下悬空引用。
	const body = aliasEditorRouterSettings(routerSettings.value, updated, draft, draft.originalName);
	if ((await persistRouterSettings({ router_settings: body })) === null) {
		// 把刚写回的 router_settings 记到本地，再次打开编辑器时读到的是新链而不是旧副本。
		routerSettings.value = { ...routerSettings.value, ...body };
		editor.value = null;
		notification.success(draft.originalName === null ? t("Alias added") : t("Alias updated"));
	}
}
async function run(name: string) {
	const resolution = resolveAliasPath(name, aliases.value, names.value, new Date()),
		resolvedModel = resolution.resolvedModel;
	if (!resolution.reachable) {
		health.value[name] = { status: "unhealthy", resolvedModel, error: resolution.error };
		return;
	}
	health.value[name] = { status: "checking", resolvedModel };
	try {
		const response = await modelsApi.checkModelGroupHealth(name);
		if (disposed) return;
		const unhealthy = Number(response.unhealthy_count ?? 0) > 0,
			healthy = Number(response.healthy_count ?? 0) > 0;
		const endpoints = Array.isArray(response.unhealthy_endpoints) ? response.unhealthy_endpoints : [],
			failure = modelRecord(endpoints[0]).error;
		health.value[name] = {
			status: healthy && !unhealthy ? "healthy" : "unhealthy",
			resolvedModel,
			error: unhealthy
				? typeof failure === "string"
					? failure
					: t("One or more target deployments failed")
				: healthy
					? undefined
					: t("Health check returned no deployments"),
		};
	} catch (error) {
		if (!disposed)
			health.value[name] = { status: "unhealthy", resolvedModel, error: error instanceof Error ? error.message : String(error) };
	}
}
async function all() {
	checking.value = true;
	try {
		await Promise.all(Object.keys(aliases.value).map(run));
	} finally {
		checking.value = false;
	}
}
/** 一条记录的全部公开名字，主名字在首位。 */
function aliasNames(name: string, value: ModelGroupAliasValue | undefined): string[] {
	return [name, ...getModelGroupAliasExtraNames(value)];
}
async function split(name: string) {
	try {
		const next = splitAliasName(aliases.value, name);
		if (await save(next)) notification.success(`Split "${name}" into its own alias`);
	} catch (error) {
		notification.error(error instanceof Error ? error.message : t("Failed to split alias"));
	}
}
async function promote(name: string) {
	try {
		const next = promoteAliasName(aliases.value, name);
		if (await save(next)) notification.success(`"${name}" is now the primary alias name`);
	} catch (error) {
		notification.error(error instanceof Error ? error.message : t("Failed to promote alias name"));
	}
}
function openMerge(name: string) {
	const record = aliasRecordFor(aliases.value, name);
	const candidates = mergeCandidates(aliases.value, name, mergeOptions.value);
	if (!record || !candidates.length) return;
	mergeError.value = "";
	mergeEditor.value = {
		name: name,
		candidates: candidates,
		sourceNames: record.publicNames,
		remainingNames: record.publicNames.filter((candidate) => candidate !== name),
		willRekey: record.key === name && record.publicNames.length > 1,
	};
}
async function merge(targetKey: string, carryAllNames = false) {
	const current = mergeEditor.value;
	if (!current) return;
	mergeError.value = "";
	try {
		const next = mergeAliasName(aliases.value, current.name, targetKey, {
			...mergeOptions.value,
			carryAllNames: carryAllNames,
		});
		const message = await persist(next);
		if (message === null) {
			mergeEditor.value = null;
			notification.success(
				carryAllNames
					? `Merged all names from the alias containing "${current.name}" into "${targetKey}"`
					: `Merged "${current.name}" into "${targetKey}"`,
			);
		} else {
			mergeError.value = message;
		}
	} catch (error) {
		mergeError.value = error instanceof Error ? error.message : t("Failed to merge alias");
	}
}
function openTransfer(name: string) {
	const record = aliasRecordFor(aliases.value, name);
	const candidates = transferCandidates(aliases.value, name);
	if (!record || !candidates.length) return;
	transferError.value = "";
	transferEditor.value = {
		name: name,
		candidates: candidates,
		sourceNames: record.publicNames,
		remainingNames: record.publicNames.filter((candidate) => candidate !== name),
		willRekey: record.key === name && record.publicNames.length > 1,
	};
}
async function transfer(targetKey: string, carryAllNames = false) {
	const current = transferEditor.value;
	if (!current) return;
	transferError.value = "";
	try {
		const next = transferAliasName(aliases.value, current.name, targetKey, { carryAllNames: carryAllNames });
		const message = await persist(next);
		if (message === null) {
			transferEditor.value = null;
			notification.success(
				carryAllNames
					? `Transferred all names from the alias containing "${current.name}" to "${targetKey}"`
					: `Transferred "${current.name}" to "${targetKey}"`,
			);
		} else {
			transferError.value = message;
		}
	} catch (error) {
		transferError.value = error instanceof Error ? error.message : t("Failed to transfer alias");
	}
}
async function remove(name: string) {
	await save(Object.fromEntries(Object.entries(aliases.value).filter(([key]) => key !== name)));
}
function requestRemove(name: string) {
	const names = aliasNames(name, aliases.value[name]);
	if (names.length <= 1) {
		void remove(name);
		return;
	}
	deleteError.value = "";
	deleteEditor.value = { name: name, names: names };
}
async function confirmRemove() {
	const current = deleteEditor.value;
	if (!current) return;
	deleteError.value = "";
	const message = await persist(Object.fromEntries(Object.entries(aliases.value).filter(([key]) => key !== current.name)));
	if (message === null) {
		deleteEditor.value = null;
	} else {
		deleteError.value = message;
	}
}
function copy(name: string) {
	void copyText(name).catch(() => undefined);
}
/**
 * 读取所有部署行的 Model Override 映射。
 *
 * 别名表本身不包含模型级 override；直接跳转合并会去掉目标 alias 节点，必须提前知道
 * 这个节点有没有强制换组。分页拉全量部署而不是只看第一页，避免目标刚好在后面的页里
 * 时误判为没有 override。读取失败时保持未就绪，界面只显示严格等价候选。
 */
async function loadModelOverrides(): Promise<Record<string, string>> {
	// 用无原型对象，避免模型名恰好是 `__proto__` 时把覆盖写成原型属性而漏检。
	const overrides = Object.create(null) as Record<string, string>;
	for (let page = 1; page <= 100; page += 1) {
		const result = await modelsApi.listModels({ page, size: 200 });
		for (const model of result.data) {
			const override = model.model_info.override_model_name;
			if (typeof override === "string" && override) overrides[model.model_name] = override;
		}
		if (page >= result.total_pages || result.data.length === 0) break;
	}
	return overrides;
}
function tick() {
	if (timer) clearTimeout(timer);
	now.value = new Date();
	if (scheduled.value) timer = setTimeout(tick, 60000 - (Date.now() % 60000));
}
function visibility() {
	if (document.visibilityState === "visible") tick();
}
watch(scheduled, tick);
onMounted(async () => {
	document.addEventListener("visibilitychange", visibility);
	tick();
	const results = await Promise.allSettled([
		modelsApi.fetchRoutableModels(),
		modelsApi.fetchLatestHealth(),
		loadModelOverrides(),
		modelsApi.fetchCallbacks(),
	]);
	if (disposed) return;
	if (results[0].status === "fulfilled") modelOptions.value = results[0].value;
	else notification.error(results[0].reason instanceof Error ? results[0].reason.message : t("Failed to load models"));
	if (results[2].status === "fulfilled") {
		modelOverrides.value = results[2].value;
		modelOverridesReady.value = true;
	}
	// 回退链存在实时 router_settings 里，目录副本可能过期；用回调接口刷新一次，
	// 编辑器打开时就能读到当前链，保存时也基于这份最新配置合并。
	if (results[3].status === "fulfilled") routerSettings.value = modelRecord(modelRecord(results[3].value).router_settings);
	if (results[1].status === "fulfilled")
		for (const [key, value] of Object.entries(modelRecord(results[1].value.latest_health_checks))) {
			if (!key.startsWith("alias:")) continue;
			const record = modelRecord(value);
			health.value[key.slice(6)] = {
				status: record.status === "healthy" ? "healthy" : record.status === "unhealthy" ? "unhealthy" : "none",
				error: typeof record.error_message === "string" ? record.error_message : undefined,
			};
		}
});
onBeforeUnmount(() => {
	disposed = true;
	if (timer) clearTimeout(timer);
	document.removeEventListener("visibilitychange", visibility);
});
</script>
<template>
	<UiCard class="model-alias-card" inset="compact"
		><header class="model-alias-heading">
			<div>
				<h3>{{ t("Model Group Aliases") }}</h3>
				<p>
					{{
						t(
							"An alias dispatches to its first target; the remaining targets are tried only when the one above fails. Optional daily time windows replace the first target while they are active. Balanced or least-recently-used allocation has no fixed order: each session lands on one target, so the Resolution column lists every target side by side with its own health.",
						)
					}}
				</p>
			</div>
			<div class="model-inline">
				<UiButton appearance="tremor" size="small" :disabled="checking || !Object.keys(aliases).length || saving" @click="all"
					><template #icon><UiIcon :name="checking ? 'LoadingOutlined' : 'ReloadOutlined'" /></template
					>{{ t("Check all") }}</UiButton
				><UiButton appearance="tremor" size="small" variant="primary" :disabled="saving" @click="open()"
					><template #icon><UiIcon name="PlusOutlined" /></template>{{ t("Add Alias") }}</UiButton
				>
			</div>
		</header>
		<div class="model-alias-table model-table-overflow">
			<table class="model-simple-table">
				<thead>
					<tr>
						<th>{{ t("Alias") }}</th>
						<th>{{ t("Resolution") }}</th>
						<th>{{ t("Health · current target") }}</th>
						<th class="model-text-right">{{ t("Actions") }}</th>
					</tr>
				</thead>
				<tbody>
					<template v-for="group in aliasGroups" :key="group.key">
						<tr class="model-family-band">
							<th colspan="4" scope="colgroup">
								<ModelFamilyLabel :family="group.family" :count="group.items.length" />
							</th>
						</tr>
						<tr
							v-for="{ name, value } in group.items"
							:key="name"
							:class="{ 'model-alias-unreachable': !resolutions[name].reachable }"
						>
							<td>
								<div class="model-alias-names">
									<div
										v-for="(aliasName, index) in aliasNames(name, value)"
										:key="aliasName"
										class="model-alias-name-line"
									>
										<ModelName
											:model="aliasName"
											:family="aliasFamily(aliases, aliasName)"
											:size="16"
											:variant="index === 0 ? 'strong' : 'plain'"
										/>
										<button
											class="model-icon-button"
											:aria-label="t('Copy alias') + ' ' + aliasName"
											@click="copy(aliasName)"
										>
											<UiIcon name="CopyOutlined" />
										</button>
										<UiTooltip v-if="index > 0" :title="t('Set as primary alias name')">
											<button
												class="model-icon-button"
												:disabled="saving"
												:aria-label="t('Set alias') + ' ' + aliasName + ' ' + t('as primary alias name')"
												@click="promote(aliasName)"
											>
												<UiIcon name="ArrowUpOutlined" />
											</button>
										</UiTooltip>
										<UiTooltip v-if="index > 0" :title="t('Split this name into its own alias')">
											<button
												class="model-icon-button"
												:disabled="saving"
												:aria-label="t('Split alias') + ' ' + aliasName"
												@click="split(aliasName)"
											>
												<UiIcon name="BranchesOutlined" />
											</button>
										</UiTooltip>
										<UiTooltip
											v-if="mergeCandidateCounts[aliasName]"
											:title="t('Merge') + ' ' + aliasName + ' ' + t('into another alias')"
										>
											<button
												class="model-icon-button"
												:disabled="saving"
												:aria-label="t('Merge alias') + ' ' + aliasName"
												@click="openMerge(aliasName)"
											>
												<UiIcon name="SwapOutlined" />
											</button>
										</UiTooltip>
										<UiTooltip
											v-if="transferCandidateCounts[aliasName]"
											:title="t('Transfer') + ' ' + aliasName + ' ' + t('to another alias')"
										>
											<button
												class="model-icon-button"
												:disabled="saving"
												:aria-label="t('Transfer alias') + ' ' + aliasName"
												@click="openTransfer(aliasName)"
											>
												<UiIcon name="ExportOutlined" />
											</button>
										</UiTooltip>
									</div>
								</div>
							</td>
							<td>
								<div v-if="objectAlias(value)?.schedule?.length" class="model-alias-schedule-summary">
									<p>
										{{ t("Default:") }}
										<ModelName
											v-for="(target, index) in aliasTargets(value)"
											:key="index"
											class="model-alias-target"
											:model="target"
											:size="14"
											variant="code"
											><code>{{ (index ? " → " : "") + target }}</code></ModelName
										>
									</p>
									<strong>{{ t("Daily ·") }} {{ objectAlias(value)?.timezone }}</strong>
									<p v-for="(window, index) in objectAlias(value)?.schedule" :key="index">
										<ModelName class="model-alias-target" :model="window.model" :size="14"
											><code
												>{{ window.start }}–{{ window.end }}{{ window.end < window.start ? " (+1 day)" : "" }} →
												{{ window.model }}</code
											></ModelName
										>
									</p>
								</div>
								<!--
										分摊规则：没有固定顺序，目标横向并排，每个目标带自己解析到部署的链路。
										健康仍由右侧一列按别名汇总，这里不重复一套检查控件。
									-->
								<div
									v-if="parallelResolutions[name]"
									class="model-alias-parallel"
									:aria-label="
										allocationLabels[getModelGroupAliasAllocation(value)] +
										' ' +
										t('targets, no fixed order:') +
										' ' +
										parallelResolutions[name].map((item) => item.target).join(', ')
									"
								>
									<span v-for="item in parallelResolutions[name]" :key="item.target" class="model-alias-parallel__item">
										<!-- 目标解析不到部署时没有链路可画，标红目标本身并用 tooltip 带出原因。 -->
										<UiTooltip :title="item.error">
											<ModelName class="model-alias-target" :model="item.target" :size="14" variant="code"
												><code :class="item.reachable ? '' : 'model-error'">{{ item.target }}</code></ModelName
											></UiTooltip
										><template v-for="(node, index) in item.path" :key="index"
											><span class="model-alias-parallel__arrow" aria-hidden="true">→</span
											><ModelName class="model-alias-target" :model="node" :size="14"
												><code
													:class="
														index < item.path.length - 1
															? 'model-alias-chain'
															: item.reachable
																? ''
																: 'model-error'
													"
													>{{ node }}</code
												></ModelName
											></template
										></span
									>
								</div>
								<div v-else class="model-alias-resolution">
									<span
										v-if="resolutions[name].path.some((node) => objectAlias(expandedAliases[node])?.schedule?.length)"
										class="model-muted"
										>{{ t("Now:") }}</span
									><template v-for="(node, index) in resolutions[name].path.slice(1)" :key="index"
										><span v-if="index">→</span
										><ModelName class="model-alias-target" :model="node" :size="14"
											><code
												:class="
													index < resolutions[name].path.length - 2
														? 'model-alias-chain'
														: resolutions[name].reachable
															? ''
															: 'model-error'
												"
												>{{ node }}</code
											></ModelName
										></template
									>
									<p v-if="resolutions[name].error" class="model-error model-small">{{ resolutions[name].error }}</p>
								</div>
								<!--
									两种表达共用的标记行：分配规则名说明「怎么分」，No recursion 说明失败后停不停。
									序号候选只在有序表达里出现，因为它就是真实的尝试顺序。
								-->
								<div
									v-if="
										displayTargets(value).targets.length > 1 ||
										!getModelGroupAliasRecurse(value) ||
										getModelGroupAliasAllocation(value) !== 'ordered'
									"
									class="model-alias-then"
								>
									<template v-if="!displayTargets(value).parallel && displayTargets(value).targets.length > 1">
										<span class="model-alias-then-label">{{ t("then") }}</span>
										<span
											v-for="(target, index) in displayTargets(value).targets.slice(1)"
											:key="index"
											class="model-alias-then-item"
										>
											<span class="model-alias-then-index" aria-hidden="true">{{ index + 2 }}</span>
											<ModelName class="model-alias-target" :model="target" :size="14"
												><code>{{ target }}</code></ModelName
											>
										</span>
									</template>
									<UiTooltip
										v-if="displayTargets(value).parallel"
										:title="allocationHints[getModelGroupAliasAllocation(value)]"
									>
										<span class="model-alias-final model-alias-allocation-chip">{{
											allocationLabels[getModelGroupAliasAllocation(value)]
										}}</span>
									</UiTooltip>
									<UiTooltip
										v-if="!getModelGroupAliasRecurse(value)"
										:title="t('A failed target stops here: its own fallback chain is not used.')"
									>
										<span class="model-alias-final"
											><UiHeroIcon name="BanIcon" :size="12" />{{ t("No recursion") }}</span
										>
									</UiTooltip>
								</div>
							</td>
							<td>
								<UiTooltip :title="checked(name).error ?? t('Checks the target selected at the time of the request')"
									><div class="model-inline">
										<UiTag
											appearance="tremor"
											size="xs"
											:color="
												checked(name).status === 'healthy'
													? 'emerald'
													: checked(name).status === 'unhealthy'
														? 'red'
														: checked(name).status === 'checking'
															? 'blue'
															: 'gray'
											"
											>{{
												checked(name).status === "none"
													? t("not checked")
													: checked(name).status === "healthy"
														? t("Healthy")
														: checked(name).status === "unhealthy"
															? t("Unhealthy")
															: checked(name).status === "checking"
																? t("Checking")
																: checked(name).status
											}}</UiTag
										><UiIcon
											v-if="checked(name).status === 'healthy' || checked(name).status === 'unhealthy'"
											:name="checked(name).status === 'healthy' ? 'CheckCircleOutlined' : 'CloseCircleOutlined'"
											:class="checked(name).status === 'healthy' ? 'model-success' : 'model-error'"
										/><button
											class="model-icon-button"
											:disabled="checked(name).status === 'checking' || saving"
											:aria-label="t('Check health for') + ' ' + name"
											@click="run(name)"
										>
											<UiIcon :name="checked(name).status === 'checking' ? 'LoadingOutlined' : 'ReloadOutlined'" />
										</button></div
								></UiTooltip>
							</td>
							<td>
								<div class="model-alias-actions">
									<UiButton
										appearance="tremor"
										variant="text"
										size="small"
										:disabled="saving"
										:aria-label="t('Edit alias') + ' ' + name"
										@click="open(name)"
										><template #icon><UiIcon name="EditOutlined" /></template></UiButton
									><UiButton
										appearance="tremor"
										variant="text"
										size="small"
										danger
										:disabled="saving"
										:aria-label="t('Delete alias') + ' ' + name"
										@click="requestRemove(name)"
										><template #icon><UiHeroIcon name="TrashIcon" /></template
									></UiButton>
								</div>
							</td>
						</tr>
					</template>
					<tr v-if="!Object.keys(aliases).length">
						<td colspan="4" class="model-table-empty">{{ t("No aliases configured") }}</td>
					</tr>
				</tbody>
			</table>
		</div>
		<UiDialog
			:open="!!editor"
			:title="editor?.originalName === null ? t('Add Alias') : t('Edit Alias')"
			:width="760"
			scroll-mode="overlay"
			@update:open="!$event && !saving && (editor = null)"
			><div v-if="editor" class="model-alias-editor">
				<ModelAliasEditorForm :draft="editor" :target-options="targetOptions" :disabled="saving" @update:draft="updateDraft" />
				<p v-if="formError" role="alert" class="model-error">{{ formError }}</p>
			</div>
			<template #footer>
				<div class="model-alias-editor-footer">
					<UiButton appearance="tremor" size="small" :disabled="saving" @click="editor = null">{{ t("Cancel") }}</UiButton
					><UiButton appearance="tremor" variant="primary" size="small" :loading="saving" @click="saveEditor">{{
						t("Save")
					}}</UiButton>
				</div>
			</template></UiDialog
		>
		<ModelAliasMergeDialog
			v-if="mergeEditor"
			:open="true"
			:name="mergeEditor.name"
			:candidates="mergeEditor.candidates"
			:source-names="mergeEditor.sourceNames"
			:remaining-names="mergeEditor.remainingNames"
			:will-rekey="mergeEditor.willRekey"
			:busy="saving"
			:error="mergeError"
			@close="mergeEditor = null"
			@confirm="merge"
		/>
		<ModelAliasTransferDialog
			v-if="transferEditor"
			:open="true"
			:name="transferEditor.name"
			:candidates="transferEditor.candidates"
			:source-names="transferEditor.sourceNames"
			:remaining-names="transferEditor.remainingNames"
			:will-rekey="transferEditor.willRekey"
			:busy="saving"
			:error="transferError"
			@close="transferEditor = null"
			@confirm="transfer"
		/>
		<UiDialog
			:open="!!deleteEditor"
			:title="t('Delete alias with multiple names?')"
			:width="560"
			scroll-mode="overlay"
			@update:open="!$event && !saving && (deleteEditor = null)"
		>
			<div v-if="deleteEditor" class="model-alias-delete">
				<p>{{ t("This record is callable as all of these names:") }}</p>
				<div class="model-alias-delete-names">
					<code v-for="aliasName in deleteEditor.names" :key="aliasName">{{ aliasName }}</code>
				</div>
				<p>{{ t("Deleting it removes every name and its routing configuration. This cannot be undone.") }}</p>
				<p v-if="deleteError" role="alert" class="model-error">{{ deleteError }}</p>
			</div>
			<template #footer>
				<div class="model-alias-editor-footer">
					<UiButton appearance="tremor" size="small" :disabled="saving" @click="deleteEditor = null">{{ t("Cancel") }}</UiButton>
					<UiButton appearance="tremor" variant="primary" size="small" danger :loading="saving" @click="confirmRemove">{{
						t("Delete all names")
					}}</UiButton>
				</div>
			</template>
		</UiDialog>
	</UiCard>
</template>
