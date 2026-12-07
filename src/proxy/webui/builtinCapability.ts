/**
 * 内置能力的执行链校验
 *
 * 保存内置能力配置时要保证执行链可运行：链非空、模型在 Router 里可路由、直连执行者
 * 引用的 Credential 已存在。这些规则对应运行路径上的真实失败点，放这里是为了让
 * 「保存时校验」和端点注册分开，将来其它入口（导入、迁移脚本）也能复用同一套判断。
 */

import { ApiError } from "../../core/api/ApiError";
import type { BuiltinCapabilityId, BuiltinCapabilitySettings } from "../../capabilities/BuiltinCapabilitiesConfig";

/** 管理端校验执行链所需的命名 Credential 列表。 */
export interface BuiltinCapabilityCredentialLister {
	/**
	 * 返回已保存的 Credential 视图列表。
	 */
	list(): Promise<ReadonlyArray<{ readonly credential_name: string }>>;
}

/**
 * 取出管理员本次提交的模型执行者名称（保留重复与顺序）。
 *
 * 同时接受新的 \`executors\` 结构与历史的 \`handler_model\` + \`fallback_models\`，
 * 两种写法共用同一套重复校验。
 * @param submitted - 本次 PUT 提交的单个能力配置
 * @returns 提交顺序下的模型执行者名称（保留重复）
 */
export function submittedExecutorModels(submitted: Record<string, unknown> | undefined): string[] {
	if (submitted === undefined) {
		return [];
	}
	const executors = submitted["executors"];
	if (Array.isArray(executors)) {
		return executors
			.map((entry) => {
				if (typeof entry !== "object" || entry === null) {
					return "";
				}
				const record = entry as Record<string, unknown>;
				if (record["type"] !== "model") {
					return "";
				}
				return String(record["model"] ?? "").trim();
			})
			.filter((model) => model.length > 0);
	}
	const handlerModel = typeof submitted["handler_model"] === "string" ? submitted["handler_model"].trim() : "";
	const fallbackModels = Array.isArray(submitted["fallback_models"])
		? (submitted["fallback_models"] as unknown[]).map((model) => String(model ?? "").trim()).filter(Boolean)
		: [];
	return [...(handlerModel.length > 0 ? [handlerModel] : []), ...fallbackModels];
}

/**
 * 校验一个内置能力的执行链。
 *
 * 三条规则与运行路径一一对应：链非空、模型名必须在 Router 里可路由、
 * 直连执行者引用的 Credential 必须已存在。这样配置错误在保存时暴露，
 * 而不是等到线上第一次联网调用才失败。
 * @param capability - 用于错误信息的能力名
 * @param settings - 归一化后的能力配置
 * @param availableModels - 当前可路由的模型名集合
 * @param credentialNames - 已保存的 Credential 名称集合；undefined 表示跳过该检查
 * @param submitted - 本次 PUT 提交的原始能力配置，用于在去重前发现重复项
 * @throws ApiError 链为空、模型不可路由、模型重复或 Credential 不存在时抛出 400
 */
export function validateCapabilityExecutors(
	capability: BuiltinCapabilityId,
	settings: BuiltinCapabilitySettings,
	availableModels: ReadonlySet<string>,
	credentialNames?: ReadonlySet<string>,
	submitted?: Record<string, unknown>,
): void {
	if (settings.enabled && settings.executors.length === 0) {
		throw ApiError.badRequest(`Enabled ${capability} capability requires at least one executor`);
	}
	// 归一化会去重，因此「同一条链里重复提交同一个模型」必须在原始载荷上检查，
	// 否则管理员的重复配置会被静默吞掉而不是收到明确报错。
	const submittedModels = submittedExecutorModels(submitted);
	const duplicated = submittedModels.find((model, index) => submittedModels.indexOf(model) !== index);
	if (duplicated !== undefined) {
		throw ApiError.badRequest(`Duplicate ${capability} executor model: ${duplicated}`);
	}
	for (const executor of settings.executors) {
		if (executor.type === "model") {
			if (!availableModels.has(executor.model)) {
				throw ApiError.badRequest(`Unknown ${capability} executor model: ${executor.model}`);
			}
			continue;
		}
		if (capability !== "web") {
			throw ApiError.badRequest(`${capability} capability does not support ${executor.type} executors`);
		}
		if (credentialNames !== undefined && !credentialNames.has(executor.credential_name)) {
			throw ApiError.badRequest(`Unknown web executor credential: ${executor.credential_name}`);
		}
	}
}
