import { afterEach, expect, it } from "vitest";
import { setLocale } from "../../platform/i18n/Locale";
import { conversationTitle } from "../logic/ChatHistoryLogic";
import { createChatHistoryStore } from "./ChatHistoryStore";

afterEach(() => setLocale("en-US"));

it("本地化空会话提示，首条消息和用户重命名不随语言改变", () => {
	let data: string | null = null;
	const store = createChatHistoryStore({
		getItem: () => data,
		setItem: (_, value) => {
			data = value;
		},
		removeItem: () => {
			data = null;
		},
	});
	try {
		setLocale("zh-CN");
		const id = store.create("example-model");
		const empty = store.active.value;
		if (!empty) throw new Error("Missing conversation");
		expect(conversationTitle(empty)).toBe("新对话");
		store.append(id, { role: "user", content: "Save" });
		expect(store.active.value?.title).toBe("Save");
		store.rename(id, "New conversation");
		const named = store.active.value;
		if (!named) throw new Error("Missing conversation");
		expect(conversationTitle(named)).toBe("New conversation");
		setLocale("en-US");
		expect(conversationTitle(named)).toBe("New conversation");
	} finally {
		store.dispose();
	}
});
