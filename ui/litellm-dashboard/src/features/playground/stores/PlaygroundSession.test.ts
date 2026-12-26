import { createPlaygroundCompareStore } from "./PlaygroundCompareStore";
import { createPlaygroundSessionData } from "../data/PlaygroundSessionData";
import type { WebUiSessionInfo } from "../../identity/support/IdentityModels";
import { afterEach, expect, it, vi } from "vitest";
import { ref } from "vue";
import { endDataSession } from "../../gateway/data/SessionScope";
import { createPlaygroundRealtimeStore } from "./PlaygroundRealtimeStore";
import { createPlaygroundSettingsStore } from "./PlaygroundSettingsStore";
import { createPlaygroundChatStore } from "./PlaygroundChatStore";
import { createPlaygroundCatalogData } from "../data/PlaygroundOptionsData";
import { sendInference } from "../data/PlaygroundInferenceData";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
afterEach(() => {
	endDataSession();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

class FakeConnection {
	static OPEN = 1;
	static latest: FakeConnection;
	readyState = FakeConnection.OPEN;
	onopen?: () => void;
	onmessage?: (event: { data: string }) => void;
	onerror?: () => void;
	send = vi.fn();
	close = vi.fn();
	constructor(readonly url: string) {
		FakeConnection.latest = this;
	}
}

function connect() {
	vi.stubGlobal("WebSocket", FakeConnection);
	const model = ref("test model");
	const audio = { initialize: vi.fn(), record: vi.fn(), play: vi.fn(), stopRecording: vi.fn(), dispose: vi.fn() };
	const store = createPlaygroundRealtimeStore({
		auth: () => ({ kind: "session" }),
		model: () => model.value,
		baseUrl: () => "https://example.invalid",
		audio,
	});
	store.connect();
	const socket = FakeConnection.latest;
	socket.onopen?.();
	return { store, model, socket, audio };
}

it("switching realtime model closes the old channel and drops its delayed messages", () => {
	const { store, model, socket } = connect();
	expect(new URL(socket.url).searchParams.get("model")).toBe("test model");
	const delayed = socket.onmessage;
	model.value = "replacement";
	expect(socket.close).toHaveBeenCalledOnce();
	expect(store.state.connected).toBe(false);
	store.connect();
	FakeConnection.latest.onopen?.();
	delayed?.({ data: JSON.stringify({ type: "response.text.delta", delta: "stale" }) });
	expect(store.state.messages.some((item) => item.content === "stale")).toBe(false);
	store.state.input = "hello";
	store.sendText();
	expect(FakeConnection.latest.send).toHaveBeenCalledTimes(2);
	store.dispose();
});
it("ending the session closes the channel and ignores pending microphone callbacks", async () => {
	const { store, socket, audio } = connect();
	const recording = deferred<boolean>();
	audio.record.mockReturnValueOnce(recording.promise);
	const pending = store.startRecording();
	endDataSession();
	recording.resolve(true);
	await pending;
	expect(socket.close).toHaveBeenCalledOnce();
	expect(audio.dispose).toHaveBeenCalledOnce();
	expect(store.state.connected || store.state.recording || store.state.connecting).toBe(false);
	store.dispose();
});
it("cancels the model catalog on release even when the underlying request stays pending", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(() => new Promise(() => {})),
	);
	const catalog = createPlaygroundCatalogData();
	const pending = catalog.load();
	catalog.dispose();
	await pending;
	expect(catalog.state.loading).toBe(false);
});
it("a pending custom model cannot override a new endpoint", () => {
	vi.useFakeTimers();
	const store = createPlaygroundSettingsStore();
	store.selectModel("custom");
	store.customModel("old");
	store.selectEndpoint("speech");
	vi.advanceTimersByTime(600);
	expect(store.state.selectedModel).toBe("");
	store.dispose();
});
it("a completed request leaves a newer draft in place", async () => {
	const response = deferred<Response>();
	vi.stubGlobal(
		"fetch",
		vi.fn(() => response.promise),
	);
	const store = createPlaygroundChatStore();
	store.settings.selectModel("test");
	store.state.input = "prior";
	const pending = store.send();
	store.state.input = "new draft";
	response.resolve(new Response("data: [DONE]\n\n"));
	await pending;
	expect(store.state.input).toBe("new draft");
	store.dispose();
});
it.each(["session", "request"])("drops an inference response after %s cancellation even when fetch ignores abort", async (scope) => {
	const response = deferred<Response>();
	const transport = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => response.promise);
	vi.stubGlobal("fetch", transport);
	const controller = new AbortController();
	const image = vi.fn();
	const pending = sendInference(
		{
			auth: { kind: "session" },
			model: "test",
			input: "hello",
			endpoint: "image",
			voice: "alloy",
			audio: null,
			traceId: "",
			tags: [],
			messages: [],
			signal: controller.signal,
		},
		{ text: vi.fn(), image },
	);
	if (scope === "session") endDataSession();
	else controller.abort();
	response.resolve(Response.json({ data: [{ url: "https://example.invalid/foo" }] }));
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	expect(transport.mock.calls[0][1].signal?.aborted).toBe(true);
	expect(image).not.toHaveBeenCalled();
});

it("shares the catalog while both panels are mounted and releases it with the last panel", async () => {
	const transport = vi.fn(async (url: string) =>
		url.includes("options") ? Response.json([{ model_name: "alpha" }]) : Response.json({}),
	);
	vi.stubGlobal("fetch", transport);
	const chat = createPlaygroundCatalogData(),
		comparison = createPlaygroundCatalogData();
	const pending = Promise.all([chat.load(), comparison.load()]);
	chat.dispose();
	await pending;
	expect(transport).toHaveBeenCalledOnce();
	expect(comparison.state.models.map((item) => item.model_group)).toEqual(["alpha"]);
	comparison.dispose();
	expect(comparison.state.models).toEqual([]);
});

it("opening Compare after Chat reuses the visible model list and picks different defaults", async () => {
	const transport = vi.fn(async () => Response.json([{ model_name: "alpha" }, { model_name: "beta" }]));
	vi.stubGlobal("fetch", transport);
	const chat = createPlaygroundCatalogData();
	await chat.load();
	const comparison = createPlaygroundCompareStore();
	await comparison.load();
	expect(transport).toHaveBeenCalledOnce();
	expect(comparison.state.comparisons.map((item) => item.model)).toEqual(["alpha", "beta"]);
	comparison.dispose();
	chat.dispose();
});

it("changing one comparison model cancels only its stream", async () => {
	const first = deferred<Response>(),
		second = deferred<Response>();
	const transport = vi
		.fn<(url: string, init: RequestInit) => Promise<Response>>()
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(second.promise);
	vi.stubGlobal("fetch", transport);
	const store = createPlaygroundCompareStore();
	store.update("1", { model: "first" });
	store.update("2", { model: "second" });
	store.state.input = "ask";
	const pending = store.send();
	store.update("1", { model: "replacement" });
	expect(transport.mock.calls.map(([, init]) => init.signal?.aborted)).toEqual([true, false]);
	const reply = () => new Response('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n');
	first.resolve(reply());
	second.resolve(reply());
	await pending;
	expect(store.state.comparisons.map((item) => item.history.state.messages.at(-1)?.content)).toEqual(["ask", "answer"]);
	expect(store.state.comparisons.every((item) => !item.loading)).toBe(true);
	store.dispose();
});

it("keeps local history and tab settings separate by account and role without claiming legacy storage", () => {
	const values = new Map([["chatHistory", "legacy"]]);
	const storage = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	};
	vi.stubGlobal("window", { localStorage: storage, sessionStorage: storage });
	const session: WebUiSessionInfo = {
		authenticated: true,
		user_id: "a",
		user_email: null,
		user_role: "writer",
		login_method: "local",
		premium_user: false,
		disabled_non_admin_personal_key_creation: false,
		server_root_path: "/",
		can_create_key: true,
		can_modify_keys: true,
	};
	const first = createPlaygroundSessionData(session, vi.fn());
	expect(first.tab?.getItem("chatHistory")).toBeNull();
	first.tab?.setItem("chatHistory", "mine");
	first.local?.setItem("selectedModel", "demo");
	for (const user of [
		{ ...session, user_role: "viewer" },
		{ ...session, user_id: "b" },
	]) {
		const other = createPlaygroundSessionData(user, vi.fn());
		expect(other.tab?.getItem("chatHistory")).toBeNull();
		expect(other.local?.getItem("selectedModel")).toBeNull();
		other.dispose();
	}
	expect(first.tab?.getItem("chatHistory")).toBe("mine");
	expect(values.get("chatHistory")).toBe("legacy");
	first.dispose();
});

it("session end interrupts an open event stream without waiting for another frame", async () => {
	const opened = deferred<void>();
	const cancel = vi.fn();
	vi.stubGlobal("fetch", () =>
		Promise.resolve(
			new Response(
				new ReadableStream({
					pull() {
						opened.resolve();
					},
					cancel,
				}),
			),
		),
	);
	const pending = sendInference(
		{
			auth: { kind: "session" },
			model: "test",
			input: "hi",
			endpoint: "chat",
			voice: "alloy",
			audio: null,
			traceId: "",
			tags: [],
			messages: [],
		},
		{ text: vi.fn() },
	);
	await opened.promise;
	await new Promise((resolve) => setTimeout(resolve, 0));
	endDataSession();
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	expect(cancel).toHaveBeenCalledOnce();
});
