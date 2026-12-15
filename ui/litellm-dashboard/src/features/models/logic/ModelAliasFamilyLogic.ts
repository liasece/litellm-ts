import { isFamilyLessModelName, type ModelFamily } from "../../../../../../src/shared/ModelFamily";
import { familyOfModel } from "../../providers/logic/ModelFamilyGrouping";
import { aliasRecordFor } from "./ModelAliasGroupingLogic";
import type { ModelGroupAliases, ModelGroupAliasValue } from "./ModelGroupAliasLogic";

/** 该 alias 配置里声明的全部目标：默认目标和时段的模型都算。 */
function configuredTargets(value: ModelGroupAliasValue | undefined): string[] {
	if (value === undefined) return [];
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return [...value];
	const targets = Array.isArray(value.targets) ? [...value.targets] : typeof value.model === "string" ? [value.model] : [];
	for (const window of value.schedule ?? []) {
		if (typeof window.model === "string") targets.push(window.model);
	}
	return targets;
}

/**
 * 汇总一个公开名字最终指向的全部家族。
 *
 * 公开名自己带品牌时（`gpt-5.6-terra`、`gemini-4-hydrogen`）以名称为准，不因为路由改到
 * 别家就换图标。裸代号（`terra`、`hydrogen`）认不出时才看目标，并沿 alias 链继续找。
 * 一个 alias 同时指向多个家族时不猜，继续放在 Unknown 组，避免按当前时段或目标顺序
 * 把多家族记录错误标成一个品牌。无家族的名字（`local` 只表示本地部署，`free` 只表示免费
 * 额度）例外：不看目标，保持 Unknown，因为它们明天可能改指向别的模型。
 */
function familiesFor(aliases: ModelGroupAliases, name: string, seen: Set<string>): Set<ModelFamily> {
	const result = new Set<ModelFamily>();
	if (seen.has(name)) return result;
	seen.add(name);
	if (isFamilyLessModelName(name)) return result;
	const direct = familyOfModel(name);
	if (direct !== undefined) {
		result.add(direct);
		return result;
	}
	const record = aliasRecordFor(aliases, name);
	if (record === undefined) return result;
	// 目标本身可能是另一条记录的附加名字，例如 terra 指向 gpt-sol 记录下的附加名。
	// 对裸代号来说实际路由比记录锚点更有说服力，所以先看目标，目标全认不出时才退回记录名。
	for (const target of configuredTargets(record.value)) {
		for (const family of familiesFor(aliases, target, seen)) result.add(family);
	}
	if (result.size > 0) return result;
	const byRecordName = familyOfModel(record.key);
	if (byRecordName !== undefined) result.add(byRecordName);
	return result;
}

/**
 * 识别 alias 展示时所属的模型家族。
 *
 * 优先使用公开名字本身的品牌；裸代号或自起名再看它指向的目标 alias、最终部署名。
 * 只有识别出的家族恰好一种时才返回结果；多家族 alias 保持未知，未知目标不构成证据。
 * @param aliases - 当前整表
 * @param name - 要分类的公开名字
 */
export function aliasFamily(aliases: ModelGroupAliases, name: string): ModelFamily | undefined {
	const families = familiesFor(aliases, name, new Set());
	if (families.size !== 1) return undefined;
	return families.values().next().value;
}
