import { getModelGroupAliasAllocation, type ModelGroupAliasValue } from "./ModelGroupAliasLogic";

/**
 * Resolution 列怎么表达一条 alias 的多个目标。
 *
 * `ordered` 的语义是「首项服务，其余只在前一项失败后接手」，所以列表按声明顺序标出主目标
 * 与带序号的候选，序号就是失败后的尝试顺序。`balanced` 与 `least-recently-used` 没有固定
 * 主目标：新会话被摊到全部同级目标，把首项画成主目标、把其余标成序号候选会让读者以为请求
 * 固定按那个顺序派发。这两种规则因此把目标并排成一组，规则标记说明「怎么分」。
 *
 * 时段命中时后端不做分摊：`FallbackHandler._selectConfiguredAliasTarget` 在
 * `selection.scheduled` 时直接返回，目标由时间决定，同级目标退成失败候选。所以只要配置了
 * 每日时段，列表就保持有序表达，避免界面承诺一个运行期不存在的分摊。
 */
export interface AliasTargetDisplay {
	/** 该记录声明的目标，保持声明顺序；编辑器留下的空行由调用方先过滤掉。 */
	targets: string[];
	/** 并排显示：目标之间没有固定顺序。 */
	parallel: boolean;
}

/**
 * 判定一条记录的多个目标该怎么展示。
 * @param value - alias 的存储形态值
 * @param targets - 声明顺序的目标，已去掉编辑器留下的空行
 * @param scheduled - 该记录是否配置了每日时段
 */
export function aliasTargetDisplay(
	value: ModelGroupAliasValue | undefined,
	targets: readonly string[],
	scheduled: boolean,
): AliasTargetDisplay {
	const allocation = getModelGroupAliasAllocation(value);
	return { targets: [...targets], parallel: !scheduled && targets.length > 1 && allocation !== "ordered" };
}
