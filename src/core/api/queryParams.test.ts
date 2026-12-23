import { firstQueryString, stringListQueryParam } from "./queryParams";

describe("firstQueryString", () => {
	it("数组取首元素，空值返回 null", () => {
		expect(firstQueryString(["a", "b"])).toBe("a");
		expect(firstQueryString("  x ")).toBe("x");
		expect(firstQueryString(undefined)).toBeNull();
		expect(firstQueryString("   ")).toBeNull();
	});
});

describe("stringListQueryParam", () => {
	it("未提供时返回 null，以区分「没传」与「传了但全空」", () => {
		expect(stringListQueryParam(undefined)).toBeNull();
		expect(stringListQueryParam(null)).toBeNull();
	});

	it("单值归一成单元素数组", () => {
		expect(stringListQueryParam("dep-1")).toEqual(["dep-1"]);
	});

	it("重复参数保留顺序并逐项 trim、丢弃空串", () => {
		expect(stringListQueryParam(["dep-1", " dep-2 ", ""])).toEqual(["dep-1", "dep-2"]);
		expect(stringListQueryParam(["", "  "])).toEqual([]);
	});
});
