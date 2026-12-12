import { computed } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLocale, setLocale, t } from "./Locale";
import { formatDateTimeLabel } from "../logic/TimeRangeLogic";

afterEach(() => setLocale("en-US"));

describe("dashboard language", () => {
	it("respects the saved choice and ignores stale values when choosing the first supported language", () => {
		expect(resolveLocale("en-US", ["zh-CN"])).toBe("en-US");
		expect(resolveLocale("invalid", ["fr-FR", "zh-Hans", "en-GB"])).toBe("zh-CN");
		expect(resolveLocale(null, ["fr-FR"])).toBe("en-US");
	});
	it("updates already rendered messages and local dates without interpreting data as translated text", () => {
		const message = computed(() => t("Page {page} of {pages}", { page: "Save {pages}", pages: 7 }));
		const date = computed(() => formatDateTimeLabel("2026-04-02T13:04"));
		const original = date.value;
		expect(message.value).toBe("Page Save {pages} of 7");
		setLocale("zh-CN");
		expect(message.value).toBe("第 Save {pages} 页，共 7 页");
		expect(date.value).not.toBe(original);
		setLocale("en-US");
		expect(date.value).toBe(original);
	});
});
