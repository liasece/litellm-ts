import { t } from "@/features/platform/i18n/Locale";
import type { ChatConversation } from "../support/ChatModels";
export function chatTitle(text: string) {
	const value = text.trim();
	return value.length <= 40 ? value : value.slice(0, 40) + "…";
}
export function trimChatHistory(items: ChatConversation[]) {
	return items.length <= 100 ? items : [...items].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100);
}
export function groupedChatHistory(items: ChatConversation[], now = new Date()) {
	const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
		yesterday = new Date(today).setDate(now.getDate() - 1),
		week = new Date(now).setDate(now.getDate() - 7);
	const order = ["Today", "Yesterday", "Last 7 Days", "Older"] as const;
	const groups: Record<(typeof order)[number], ChatConversation[]> = { Today: [], Yesterday: [], "Last 7 Days": [], Older: [] };
	for (const item of items) {
		const time = item.updatedAt;
		const group = time >= today ? "Today" : time >= yesterday ? "Yesterday" : time > week ? "Last 7 Days" : "Older";
		groups[group].push(item);
	}
	return order.filter((group) => groups[group].length).map((group) => ({ group, items: groups[group] }));
}
export function chatGreeting(now = new Date()) {
	const hour = now.getHours();
	return hour >= 5 && hour < 12 ? "Good morning" : hour >= 12 && hour < 17 ? "Good afternoon" : "Good evening";
}
export function chatTimestamp(timestamp: number) {
	const date = new Date(timestamp);
	return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
}

// Empty conversations use a stable title until the first message. Never translate a user's actual message or rename.
export function conversationTitle(conversation: ChatConversation) {
	return !conversation.messages.length && conversation.title === "New conversation" ? t("New conversation") : conversation.title;
}
