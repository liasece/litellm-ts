import { t } from "@/features/platform/i18n/Locale";

export interface RequestFailureCopy {
	title: string;
	message: string;
	/** 只在已确认本次未计费时显示；不确定就不替用户下结论。 */
	nextStep: string | null;
	notBilled: boolean;
}

/**
 * 日志顶部的失败摘要先说人话，原始 error_information 仍原样留在可展开详情里。
 * 目前仅对已在实际日志中见过的“结算读取不到 usage 字段”给出领域化文案；其它异常
 * 保持通用说明，不根据零星关键词猜测根因。
 */
export function requestFailureCopy(errorMessage: unknown, spend: number | null | undefined): RequestFailureCopy {
	const message = typeof errorMessage === "string" ? errorMessage : "";
	const unreadableUsage = /prompt_tokens/i.test(message) && /cannot read propert|undefined|null/i.test(message);
	if (!unreadableUsage) {
		return { title: t("Request Failed"), message: t("The gateway could not complete this request."), nextStep: null, notBilled: false };
	}
	const notBilled = spend === 0;
	return {
		title: t("Request Failed") + " · " + t("Billing incomplete"),
		message: t("The gateway could not read the usage fields from the response, so billing could not complete."),
		notBilled,
		nextStep: notBilled
			? t("This request was not billed. You can retry; if it happens again, copy the Request ID when reporting it.")
			: null,
	};
}
