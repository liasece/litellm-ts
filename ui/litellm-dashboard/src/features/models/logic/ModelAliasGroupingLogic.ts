import { t } from "@/features/platform/i18n/Locale";
/**
 * 多名字 alias 的纯数据操作：拆分、合并与等价判断。
 *
 * 这里不碰 Vue 和网络，只接收整张 alias 表并返回新表。页面拿到结果后仍然走
 * 现有的整表保存接口，因此失败时不会留下半完成的本地状态。
 */
import { objectAlias } from "./AliasResolutionLogic";
import { modelRecord } from "../support/ModelModels";
import {
	DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
	getModelGroupAliasExtraNames,
	getModelGroupAliasRecurse,
	isModelGroupAliasAllocation,
	type ModelGroupAliases,
	type ModelGroupAliasValue,
} from "./ModelGroupAliasLogic";

/** 合并弹窗里的一条候选目标。 */
export interface AliasMergeCandidate {
	/** 目标记录的 map key，也就是它的主名字。 */
	key: string;
	/** 目标记录当前的完整值。 */
	value: ModelGroupAliasValue;
	/** 目标记录的全部公开名字，主名字在首位。 */
	publicNames: string[];
	/**
	 * 这条候选是不是当前名字的直接跳转目标。
	 *
	 * 普通候选与当前记录的路由配置等价；直接跳转候选本身配置不同，只是因为当前名字
	 * 只指向它，把名字挂过去只会去掉中间这一跳。弹窗对两种候选要给不同的解释。
	 */
	redirect: boolean;
	/**
	 * 这条候选是不是当前名字的上游 alias，也就是目标当前直接指向当前记录。
	 *
	 * 反向合并保留目标的主名字，但把目标原来的单目标值替换成当前记录的路由，再把
	 * 当前名字挂到目标下面；否则目标会指向已经成为自己附加名字的键，形成自指。
	 */
	reverse: boolean;
}

/** 合并判断需要的额外配置。 */
export interface AliasMergeOptions {
	/**
	 * 当前 router_settings，用于检查直接跳转目标自己是否配置了 fallback。
	 *
	 * 不传时不做直接跳转候选：不知道目标 fallback 就判断不了合并会不会改变行为。
	 */
	routerSettings?: unknown;
	/**
	 * 模型组名到 `model_info.override_model_name` 的映射。
	 *
	 * Model Override 会在 alias 展开前把请求强制换组；直接跳转合并会去掉中间 alias 节点，
	 * 也就丢掉了这个节点上的 override。源名字自己有 override 时，真实请求根本不会走 alias
	 * 边。因此不知道两边有没有 override 时同样不做直接跳转候选。
	 */
	modelOverrides?: Readonly<Record<string, string>>;
	/**
	 * 是否把源记录的全部公开名字一起移动。
	 *
	 * 默认只移动被点击的名字；只有弹窗里明确勾选时才带上同一条 alias 的其它名字。
	 * 目标记录自己的公开名字始终保留。
	 */
	carryAllNames?: boolean;
}

/** 转移弹窗里的一条目标记录。与合并候选不同，转移允许任意其它 alias。 */
export interface AliasTransferCandidate {
	/** 目标记录的 map key，也就是它的主名字。 */
	key: string;
	/** 目标记录当前的完整值。 */
	value: ModelGroupAliasValue;
	/** 目标记录的全部公开名字，主名字在首位。 */
	publicNames: string[];
}

/** 只涉及名字归属的操作选项。 */
export type AliasNameMoveOptions = Pick<AliasMergeOptions, "carryAllNames">;

/** alias 对象形态里已经实现语义的字段；未知字段不能在合并时静默丢掉。 */
const KNOWN_ALIAS_FIELDS = new Set(["model", "targets", "names", "recurse", "allocation", "hidden", "timezone", "schedule"]);

/** 一个公开名字所属的记录。 */
export interface AliasRecordRef {
	key: string;
	value: ModelGroupAliasValue;
	/** 主名字 + 附加名字；主名字在首位。 */
	publicNames: string[];
}

/** 把字符串/数组/对象三种写法归一成可比较的结构，names 不参与比较。 */
function canonicalAlias(value: ModelGroupAliasValue): Record<string, unknown> {
	const record = typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
	const targets =
		typeof value === "string"
			? [value]
			: Array.isArray(value)
				? [...value]
				: Array.isArray(record?.["targets"])
					? [...(record["targets"] as string[])]
					: typeof record?.["model"] === "string"
						? [record["model"]]
						: [];
	const rawSchedule = Array.isArray(record?.["schedule"]) ? record["schedule"] : [];
	const schedule = rawSchedule
		.map((window) => {
			const entry = typeof window === "object" && window !== null ? (window as Record<string, unknown>) : {};
			return { start: entry["start"], end: entry["end"], model: entry["model"] };
		})
		.sort(
			(left, right) =>
				String(left.start).localeCompare(String(right.start)) ||
				String(left.end).localeCompare(String(right.end)) ||
				String(left.model).localeCompare(String(right.model)),
		);
	const known = new Set(["model", "targets", "names", "recurse", "allocation", "hidden", "timezone", "schedule"]);
	const unknown = Object.fromEntries(
		Object.entries(record ?? {})
			.filter(([key]) => !known.has(key))
			.sort(([left], [right]) => left.localeCompare(right)),
	);
	return {
		targets,
		recurse: record?.["recurse"] !== false,
		allocation: isModelGroupAliasAllocation(record?.["allocation"]) ? record?.["allocation"] : DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
		hidden: record?.["hidden"] === true,
		timezone: schedule.length > 0 ? (record?.["timezone"] ?? "") : "",
		schedule,
		unknown,
	};
}

/** 对象形态里是否出现运行时还不认识的字段。 */
function hasUnknownFields(value: ModelGroupAliasValue): boolean {
	if (typeof value !== "object" || Array.isArray(value) || value === null) {
		return false;
	}
	return Object.keys(value).some((key) => !KNOWN_ALIAS_FIELDS.has(key));
}

/** 记录是否要求从模型列表隐藏；旧写法没有对象形态，视为不隐藏。 */
function isHidden(value: ModelGroupAliasValue): boolean {
	return objectAlias(value)?.hidden === true;
}

/** 名字是否被部署级 override 强制换组；有 override 时 alias 本身不会参与解析。 */
function hasModelOverride(overrides: Readonly<Record<string, string>> | undefined, name: string): boolean {
	return (
		overrides !== undefined &&
		Object.prototype.hasOwnProperty.call(overrides, name) &&
		overrides[name] !== undefined &&
		overrides[name] !== ""
	);
}

/**
 * 读取一个「纯跳转」目标。
 *
 * 只有单目标、无时段的值才算纯跳转源：字符串、单元素数组、单个 targets、旧 model
 * 字段都归一成同一个判断。目标记录自己可以有多目标，那个判断由
 * {@link hasStaticConfiguredTargets} 负责，不能把源和目标的条件混在一起。
 * @param value - 待判断的 alias 值
 */
function singleConfiguredTarget(value: ModelGroupAliasValue): string | undefined {
	if (typeof value === "string") {
		return value.trim() ? value : undefined;
	}
	if (Array.isArray(value)) {
		return value.length === 1 && value[0]?.trim() ? value[0] : undefined;
	}
	const config = objectAlias(value);
	if (!config || config.schedule?.length) {
		return undefined;
	}
	const targets = config.targets ?? (config.model === undefined ? [] : [config.model]);
	return targets.length === 1 && targets[0]?.trim() ? targets[0] : undefined;
}

/**
 * 目标记录是否有一组静态目标。
 *
 * 直接跳转只要求发起跳转的一端是纯单目标包装层；被指向的一端本来就是源记录当前
 * 解析到的那份目标列表，所以它有几个目标并不构成新的路由语义。带时段的目标不在此列，
 * 因为它的主目标会随时间切换，保守起见不参与这种压平。
 * @param value - 被指向记录的值
 */
function hasStaticConfiguredTargets(value: ModelGroupAliasValue): boolean {
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) {
		return value.length > 0 && value.every((target) => typeof target === "string" && target.trim().length > 0);
	}
	const config = objectAlias(value);
	if (!config || config.schedule?.length) return false;
	const targets = config.targets ?? (config.model === undefined ? [] : [config.model]);
	return targets.length > 0 && targets.every((target) => typeof target === "string" && target.trim().length > 0);
}

/**
 * 目标 alias 是否配置了自己的 fallback。
 *
 * A 直接指向 B 时，请求会走到 B 这个节点，B 的 fallback 条目仍会参与；合并后 A 变成
 * B 的一个名字，请求直接使用 B 的路由值，不再经过 B 节点，这份 fallback 就丢了。
 * 因此只有目标没有显式 fallback 时才允许直接跳转合并。
 * @param routerSettings - 当前 router_settings
 * @param name - 当前名字直指的目标名
 */
function hasConfiguredFallback(routerSettings: unknown, name: string): boolean {
	const fallbacks = modelRecord(routerSettings)["fallbacks"];
	const groups = Array.isArray(fallbacks) ? fallbacks : [fallbacks];
	// 运行时查找 fallback 时还会去掉 provider 前缀；目标名 `openai/foo` 在 fallback
	// 里写成 `foo` 同样会在跳转节点上生效，检查时要把这些后缀一起覆盖。
	const names = [name];
	for (let index = name.indexOf("/"); index >= 0; index = name.indexOf("/", index + 1)) {
		names.push(name.slice(index + 1));
	}
	for (const candidate of names) {
		for (const group of groups) {
			const record = modelRecord(group);
			if (!Object.prototype.hasOwnProperty.call(record, candidate)) {
				continue;
			}
			const value = record[candidate];
			if (Array.isArray(value)) {
				if (value.length > 0) return true;
				continue;
			}
			const targets = modelRecord(value)["targets"];
			if (Array.isArray(targets) && targets.length > 0) return true;
		}
	}
	return false;
}

/**
 * 判断「把 name 移到 targetKey」是不是一次安全的直接跳转合并。
 *
 * 安全条件是保守的：源必须是单目标且没有时段；目标可以单目标，也可以静态多目标，
 * 但不能有会随时间切换目标的时段。hidden 相同，两边都没有 Model Override，目标
 * 没有自己的 fallback；源关闭 recurse 时目标不能开启，否则合并后目标会多展开一层
 * fallback。任何未知字段都拒绝，避免把未来新增的语义字段静默丢掉。
 * @param aliases - 当前整表
 * @param name - 要移动的公开名字
 * @param targetKey - 目标记录的主名字
 * @param routerSettings - 当前 router_settings；未提供时不做直接跳转判断
 * @param modelOverrides - 模型组到 override 目标的映射；未提供时不做直接跳转判断
 */
function isSafeRedirectMerge(
	aliases: ModelGroupAliases,
	name: string,
	targetKey: string,
	routerSettings: unknown,
	modelOverrides: Readonly<Record<string, string>> | undefined,
	lookup = (publicName: string) => aliasRecordFor(aliases, publicName),
): boolean {
	if (routerSettings === undefined || modelOverrides === undefined) {
		return false;
	}
	// 源名字自己若有部署级 override，真实请求根本不会走这条 alias 边；压平讨论的是
	// 不存在的跳转，合并也改不了它的实际路由。
	if (hasModelOverride(modelOverrides, name)) {
		return false;
	}
	const source = lookup(name);
	const target = Object.prototype.hasOwnProperty.call(aliases, targetKey) ? aliases[targetKey] : undefined;
	if (!source || target === undefined || source.key === targetKey) {
		return false;
	}
	const redirectName = singleConfiguredTarget(source.value);
	if (redirectName === undefined) {
		return false;
	}
	const redirectRecord = lookup(redirectName);
	if (redirectRecord?.key !== targetKey) {
		return false;
	}
	if (!hasStaticConfiguredTargets(target)) {
		return false;
	}
	if (isHidden(source.value) !== isHidden(target)) {
		return false;
	}
	if (!getModelGroupAliasRecurse(source.value) && getModelGroupAliasRecurse(target)) {
		return false;
	}
	if (hasUnknownFields(source.value) || hasUnknownFields(target)) {
		return false;
	}
	if (hasModelOverride(modelOverrides, redirectName)) {
		return false;
	}
	return !hasConfiguredFallback(routerSettings, redirectName);
}

/**
 * 判断把当前记录反向并入 `targetKey` 是否安全。
 *
 * 反向合并的前提与正向完全相同：目标当前直接指向当前记录，目标自己是单目标且没有
 * 时段，hidden 相同，两端没有 Model Override，当前记录没有会丢失的 fallback。区别
 * 只在结果：目标保留主名字并继承当前记录的路由（当前记录可以是静态多目标），当前
 * 记录的名字被移过去。
 * @param aliases - 当前整表
 * @param source - 当前名字所属的记录
 * @param targetKey - 反向合并后保留的主名字
 * @param routerSettings - 当前 router_settings；未提供时不做直接跳转判断
 * @param modelOverrides - 模型组到 override 目标的映射；未提供时不做直接跳转判断
 */
function isSafeReverseRedirectMerge(
	aliases: ModelGroupAliases,
	source: AliasRecordRef,
	targetKey: string,
	routerSettings: unknown,
	modelOverrides: Readonly<Record<string, string>> | undefined,
): boolean {
	const target = aliases[targetKey];
	if (target === undefined) {
		return false;
	}
	const targetRedirectName = singleConfiguredTarget(target);
	if (targetRedirectName === undefined) {
		return false;
	}
	const targetRedirectRecord = aliasRecordFor(aliases, targetRedirectName);
	if (targetRedirectRecord?.key !== source.key) {
		return false;
	}
	return isSafeRedirectMerge(aliases, targetKey, source.key, routerSettings, modelOverrides);
}

/** 稳定序列化，避免对象字段顺序不同导致两个等价配置被当成不同。 */
function stableStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

/** 一个 alias 值的规范签名；names 被忽略，因为合并只改变名字归属。 */
export function aliasSignature(value: ModelGroupAliasValue): string {
	return stableStringify(canonicalAlias(value));
}

/** 两个 alias 是否只有名字不同、路由配置完全一致。 */
export function aliasValuesEquivalent(left: ModelGroupAliasValue, right: ModelGroupAliasValue): boolean {
	return aliasSignature(left) === aliasSignature(right);
}

/** 去掉 names 字段，得到一条新记录从旧记录继承的路由配置。 */
function withoutNames(value: ModelGroupAliasValue): ModelGroupAliasValue {
	if (typeof value !== "object" || Array.isArray(value) || value.names === undefined) {
		return value;
	}
	const rest = { ...value };
	delete rest.names;
	return rest;
}

/** 从公开名字找到所属记录；主名字和附加名字都能定位。 */
export function aliasRecordFor(aliases: ModelGroupAliases, name: string): AliasRecordRef | undefined {
	if (Object.prototype.hasOwnProperty.call(aliases, name)) {
		return { key: name, value: aliases[name]!, publicNames: [name, ...getModelGroupAliasExtraNames(aliases[name])] };
	}
	for (const [key, value] of Object.entries(aliases)) {
		const extra = getModelGroupAliasExtraNames(value).find((candidate) => candidate === name);
		if (extra !== undefined) {
			return { key: key, value: value, publicNames: [key, ...getModelGroupAliasExtraNames(value)] };
		}
	}
	return undefined;
}

/**
 * 列表只需知道哪些名字显示合并入口。等价记录按签名分组，直接跳转只检查真实存在的边。
 * 反向合并时移动的是指向当前记录的主名，不能把某个无 override 的附加名当成它的主名。
 * 用户打开弹窗后再由 mergeCandidates 生成具体目标，提交时仍重新校验。
 */
export function mergeableAliasNames(aliases: ModelGroupAliases, options: AliasMergeOptions): ReadonlySet<string> {
	const owners = new Map<string, AliasRecordRef>();
	const signatures = new Map<string, AliasRecordRef>();
	const result = new Set<string>();
	function mark(record: AliasRecordRef) {
		for (const name of record.publicNames) result.add(name);
	}
	for (const [key, value] of Object.entries(aliases)) {
		const record = { key, value, publicNames: [key, ...getModelGroupAliasExtraNames(value)] };
		owners.set(key, record);
		for (const name of record.publicNames) if (!owners.has(name)) owners.set(name, record);
		const signature = aliasSignature(value);
		const equivalent = signatures.get(signature);
		if (equivalent) {
			mark(record);
			mark(equivalent);
		} else signatures.set(signature, record);
	}
	if (options.routerSettings === undefined || options.modelOverrides === undefined) return result;
	const lookup = (name: string) => owners.get(name);
	for (const [name, source] of owners) {
		const targetName = singleConfiguredTarget(source.value);
		const target = targetName === undefined ? undefined : lookup(targetName);
		if (!target || !isSafeRedirectMerge(aliases, name, target.key, options.routerSettings, options.modelOverrides, lookup)) continue;
		result.add(name);
		if (name === source.key) mark(target);
	}
	return result;
}

/**
 * 可作为 `name` 合并目标的记录。
 *
 * 先返回签名相同的等价记录；再返回当前名字直接指向的目标，以及当前直接指向它的
 * 上游 alias。后两种候选都只去掉一跳，前提是这次压平不会丢掉中间节点的 fallback、
 * hidden 或 recurse 语义。被指向的目标可以是静态单目标或多目标，因为那已经是源记录
 * 当前解析到的同一份目标列表。所有候选都不能让请求改投到另一组部署，因此目标记录
 * 必须已经存在。
 * @param aliases - 当前整表
 * @param name - 要移动的公开名字
 * @param options - 当前 router_settings 与 Model Override 映射；缺任一项时不提供直接跳转候选
 */
export function mergeCandidates(aliases: ModelGroupAliases, name: string, options: AliasMergeOptions = {}): AliasMergeCandidate[] {
	const source = aliasRecordFor(aliases, name);
	if (source === undefined) {
		return [];
	}
	const signature = aliasSignature(source.value);
	const candidates: AliasMergeCandidate[] = [];
	const seen = new Set<string>();
	for (const [key, value] of Object.entries(aliases)) {
		if (key === source.key || aliasSignature(value) !== signature) {
			continue;
		}
		candidates.push({
			key: key,
			value: value,
			publicNames: [key, ...getModelGroupAliasExtraNames(value)],
			redirect: false,
			reverse: false,
		});
		seen.add(key);
	}
	const redirectName = singleConfiguredTarget(source.value);
	const redirectRecord = redirectName === undefined ? undefined : aliasRecordFor(aliases, redirectName);
	if (
		redirectRecord !== undefined &&
		!seen.has(redirectRecord.key) &&
		isSafeRedirectMerge(aliases, name, redirectRecord.key, options.routerSettings, options.modelOverrides)
	) {
		candidates.push({
			key: redirectRecord.key,
			value: redirectRecord.value,
			publicNames: redirectRecord.publicNames,
			redirect: true,
			reverse: false,
		});
		seen.add(redirectRecord.key);
	}
	for (const [key, value] of Object.entries(aliases)) {
		if (key === source.key || seen.has(key)) {
			continue;
		}
		if (!isSafeReverseRedirectMerge(aliases, source, key, options.routerSettings, options.modelOverrides)) {
			continue;
		}
		candidates.push({
			key: key,
			value: value,
			publicNames: [key, ...getModelGroupAliasExtraNames(value)],
			redirect: false,
			reverse: true,
		});
		seen.add(key);
	}
	return candidates;
}

/**
 * 把一个附加名字拆成独立记录。
 *
 * 只有附加名字可以拆；主名字代表整条记录，拆它等于复制整条记录，不是这个动作的语义。
 * 新记录插在原记录后面，路由配置完全相同，只是不再带 names。
 * @param aliases - 当前整表
 * @param name - 要拆走的附加名字
 */
export function splitAliasName(aliases: ModelGroupAliases, name: string): ModelGroupAliases {
	const source = aliasRecordFor(aliases, name);
	if (source === undefined) {
		throw new Error(`Alias name "${name}" does not exist.`);
	}
	if (source.key === name) {
		throw new Error(t("Only an additional name can be split."));
	}
	const remaining = source.publicNames.filter((candidate) => candidate !== name);
	const sourceValue = {
		...(withoutNames(source.value) as Record<string, unknown>),
		...(remaining.length > 1 ? { names: remaining.slice(1) } : {}),
	};
	const splitValue = withoutNames(source.value);
	const result: ModelGroupAliases = {};
	for (const [key, value] of Object.entries(aliases)) {
		if (key !== source.key) {
			result[key] = value;
			continue;
		}
		result[key] = sourceValue as ModelGroupAliasValue;
		result[name] = splitValue;
	}
	return result;
}

/**
 * 把一个附加名字提升为记录的主名字（map 键）。
 *
 * 主名字只是记录在配置里的锚点，所有公开名字都独立对外解析。提升时把旧主名字放回
 * `names` 首位，其余附加名字保持原顺序；路由值本身不动，所以请求落点、hidden、时段
 * 和 fallback 都不变。新记录占用旧记录在表里的位置，避免列表分组因为一次重排跳到最后。
 * @param aliases - 当前整表
 * @param name - 要提升的附加名字
 */
export function promoteAliasName(aliases: ModelGroupAliases, name: string): ModelGroupAliases {
	const source = aliasRecordFor(aliases, name);
	if (source === undefined) {
		throw new Error(`Alias name "${name}" does not exist.`);
	}
	if (source.key === name) {
		throw new Error(t("Only an additional name can be promoted."));
	}
	const names = source.publicNames.filter((candidate) => candidate !== name);
	const value = withAliasNames(withoutNames(source.value), names);
	const result: ModelGroupAliases = {};
	for (const [key, current] of Object.entries(aliases)) {
		if (key === source.key) {
			result[name] = value;
			continue;
		}
		result[key] = current;
	}
	return result;
}

/** 从源记录选出这次要移动的公开名字；默认只移动被点击的名字。 */
function namesToMove(source: AliasRecordRef, name: string, carryAllNames: boolean | undefined): string[] {
	return carryAllNames ? [...source.publicNames] : [name];
}

/**
 * 执行名字移动：保持未涉及的记录原样，按源记录和目标记录重建整张表。
 *
 * 源记录没有剩余名字时整条删除；还有剩余名字时，第一个接任 map 键，其余继续作为
 * 它的附加名字。多个名字移动时按源记录里的顺序追加到目标；目标路由由调用方决定，
 * 本函数只追加名字。
 */
function moveAliasNames(
	aliases: ModelGroupAliases,
	source: AliasRecordRef,
	targetKey: string,
	movingNames: readonly string[],
): ModelGroupAliases {
	const remaining = source.publicNames.filter((candidate) => !movingNames.includes(candidate));
	const result: ModelGroupAliases = {};
	for (const [key, value] of Object.entries(aliases)) {
		if (key === source.key) {
			if (remaining.length > 0) {
				const nextKey = remaining[0]!;
				const nextValue: Record<string, unknown> = { ...(withoutNames(source.value) as Record<string, unknown>) };
				if (remaining.length > 1) {
					nextValue["names"] = remaining.slice(1);
				}
				result[nextKey] = nextValue as ModelGroupAliasValue;
			}
			continue;
		}
		if (key === targetKey) {
			let nextValue = value;
			for (const movingName of movingNames) {
				nextValue = appendAliasName(nextValue, movingName);
			}
			result[key] = nextValue;
			continue;
		}
		result[key] = value;
	}
	return result;
}

/**
 * 把一个公开名字合并到 `targetKey` 指向的记录。
 *
 * 默认只移动当前名字：源记录其它名字不动；如果移动的是源主名字，剩下的第一个名字接任
 * 主名字，其余仍作为它的附加名字。源记录没有剩余名字时整条删除。设置
 * `carryAllNames` 时改为移动源记录的全部公开名字，源记录随后整条删除。目标记录通常要
 * 与源记录配置等价；如果源名字只直接指向目标，或目标只直接指向当前记录，并且压平满足
 * 安全条件，也允许合并，从而去掉中间这一跳。
 * @param aliases - 当前整表
 * @param name - 要移动的公开名字
 * @param targetKey - 目标记录的主名字
 * @param options - 当前 router_settings 与 Model Override 映射，以及是否携带全部名字
 */
export function mergeAliasName(
	aliases: ModelGroupAliases,
	name: string,
	targetKey: string,
	options: AliasMergeOptions = {},
): ModelGroupAliases {
	const source = aliasRecordFor(aliases, name);
	const target = aliases[targetKey];
	if (source === undefined) {
		throw new Error(`Alias name "${name}" does not exist.`);
	}
	if (target === undefined) {
		throw new Error(`Target alias "${targetKey}" does not exist.`);
	}
	if (source.key === targetKey) {
		throw new Error(t("An alias cannot be merged into itself."));
	}
	const equivalent = aliasValuesEquivalent(source.value, target);
	const forward = !equivalent && isSafeRedirectMerge(aliases, name, targetKey, options.routerSettings, options.modelOverrides);
	const reverse =
		!equivalent && !forward && isSafeReverseRedirectMerge(aliases, source, targetKey, options.routerSettings, options.modelOverrides);
	if (!equivalent && !forward && !reverse) {
		throw new Error(t("Only aliases with identical routing configuration or a safe direct link in either direction can be merged."));
	}
	if (reverse) {
		// 目标原来的值是「指向当前记录」，直接挂名字会形成自指。反向合并把目标的值换成
		// 当前记录的路由，同时保留目标原有的附加名字，再把要移动的名字追加进去。
		const targetNames = getModelGroupAliasExtraNames(target);
		const donorValue = withoutNames(source.value);
		const prepared: ModelGroupAliases = {
			...aliases,
			[targetKey]: targetNames.length > 0 ? withAliasNames(donorValue, targetNames) : donorValue,
		};
		return moveAliasNames(prepared, source, targetKey, namesToMove(source, name, options.carryAllNames));
	}
	return moveAliasNames(aliases, source, targetKey, namesToMove(source, name, options.carryAllNames));
}

/**
 * 列出可以把 `name` 转移过去的其它 alias。
 *
 * 转移是显式改写路由，不像合并那样要求目标等价，所以这里只排除名字当前所属的记录。
 * 目标是否安全由用户在弹窗里确认，函数本身不做路由推断。
 * @param aliases - 当前整表
 * @param name - 要转移的公开名字
 */
export function transferCandidates(aliases: ModelGroupAliases, name: string): AliasTransferCandidate[] {
	const source = aliasRecordFor(aliases, name);
	if (source === undefined) {
		return [];
	}
	const candidates: AliasTransferCandidate[] = [];
	for (const [key, value] of Object.entries(aliases)) {
		if (key === source.key) {
			continue;
		}
		candidates.push({ key: key, value: value, publicNames: [key, ...getModelGroupAliasExtraNames(value)] });
	}
	return candidates;
}

/**
 * 把 `name` 转移到 `targetKey` 指向的任意其它 alias。
 *
 * 这是有意的路由改写，不检查两边配置是否等价；转移后该名字使用目标记录的完整路由值、
 * hidden 和时段。默认只移动被点击的名字，`carryAllNames` 为真时连同源记录的其它公开
 * 名字一起移动，源记录整条删除。
 * @param aliases - 当前整表
 * @param name - 要转移的公开名字
 * @param targetKey - 目标记录的主名字
 * @param options - 是否携带源记录的全部名字
 */
export function transferAliasName(
	aliases: ModelGroupAliases,
	name: string,
	targetKey: string,
	options: AliasNameMoveOptions = {},
): ModelGroupAliases {
	const source = aliasRecordFor(aliases, name);
	const target = aliases[targetKey];
	if (source === undefined) {
		throw new Error(`Alias name "${name}" does not exist.`);
	}
	if (target === undefined) {
		throw new Error(`Target alias "${targetKey}" does not exist.`);
	}
	if (source.key === targetKey) {
		throw new Error(t("An alias cannot be transferred into itself."));
	}
	return moveAliasNames(aliases, source, targetKey, namesToMove(source, name, options.carryAllNames));
}

/** 给一条路由值补上一组 names；字符串/数组先折成对象，保留原有目标顺序。 */
function withAliasNames(value: ModelGroupAliasValue, names: readonly string[]): ModelGroupAliasValue {
	if (typeof value === "string") {
		return { targets: [value], names: [...names] };
	}
	if (Array.isArray(value)) {
		return { targets: [...value], names: [...names] };
	}
	return { ...(value as Record<string, unknown>), names: [...names] };
}

/** 把一个名字追加到一条路由值的 names；字符串/数组先折成对象，保留原有目标顺序。 */
function appendAliasName(value: ModelGroupAliasValue, name: string): ModelGroupAliasValue {
	if (typeof value === "string") {
		return { targets: [value], names: [name] };
	}
	if (Array.isArray(value)) {
		return { targets: [...value], names: [name] };
	}
	const record = value as Record<string, unknown>;
	return { ...record, names: [...getModelGroupAliasExtraNames(value), name] };
}
