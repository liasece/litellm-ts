import { afterEach, expect, it, vi } from "vitest";
import { nextTick } from "vue";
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

it("流式正文即时更新，定期保存最新快照，离开页面时不丢最后一段也不再后台写入", async () => {
	vi.useFakeTimers();
	const save = vi.fn<(key: string, value: string) => void>();
	const store = createChatHistoryStore({ getItem: () => null, setItem: save, removeItem: vi.fn() });
	try {
		const id = store.create("example");
		store.append(id, { role: "assistant", content: "" });
		for (let frame = 0; frame < 10; frame++) {
			store.assistant(id, { content: "answer " + frame });
			expect(store.active.value?.messages[0].content).toBe("answer " + frame);
			await nextTick();
			vi.advanceTimersByTime(50);
		}
		expect(save).toHaveBeenCalledOnce();
		expect(save.mock.calls[0][1]).toContain("answer 9");
		store.assistant(id, { content: "complete" });
		store.dispose();
		expect(save.mock.calls[1][1]).toContain("complete");
		vi.runAllTimers();
		expect(save).toHaveBeenCalledTimes(2);
	} finally {
		store.dispose();
		vi.useRealTimers();
	}
});
