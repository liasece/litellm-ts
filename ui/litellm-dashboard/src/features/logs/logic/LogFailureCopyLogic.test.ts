import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "@/features/platform/i18n/Locale";
import { requestFailureCopy } from "./LogFailureCopyLogic";

describe("request failure copy", () => {
	afterEach(() => setLocale("en-US"));

	it("turns the observed TypeError into a billing explanation while keeping a safe next step", () => {
		const copy = requestFailureCopy("Cannot read properties of null (reading 'prompt_tokens')", 0);
		expect(copy.title).toBe("Request Failed · Billing incomplete");
		expect(copy.message).toContain("could not read the usage fields");
		expect(copy.notBilled).toBe(true);
		expect(copy.nextStep).toContain("not billed");
		expect(copy.nextStep).toContain("Request ID");
	});

	it("does not claim a request was not billed when the recorded spend is nonzero or unknown", () => {
		const message = "Cannot read properties of null (reading 'prompt_tokens')";
		expect(requestFailureCopy(message, 0.01).notBilled).toBe(false);
		expect(requestFailureCopy(message, 0.01).nextStep).toBeNull();
		expect(requestFailureCopy(message, null).notBilled).toBe(false);
	});

	it("uses the same generic explanation and invents no root cause for unknown messages", () => {
		for (const message of ["terminated (cause: terminated)", undefined, ""]) {
			const copy = requestFailureCopy(message, 0);
			expect(copy.title).toBe("Request Failed");
			expect(copy.message).toBe("The gateway could not complete this request.");
			expect(copy.notBilled).toBe(false);
		}
	});

	it("localizes the summary in Chinese without changing what the raw copy action receives", () => {
		setLocale("zh-CN");
		const copy = requestFailureCopy("Cannot read properties of null (reading 'prompt_tokens')", 0);
		expect(copy.title).toBe("请求失败 · 无法完成结算");
		expect(copy.message).toBe("未读取到响应中的用量字段，无法完成本次结算。");
		expect(copy.nextStep).toContain("本次请求未计费");
	});
});
