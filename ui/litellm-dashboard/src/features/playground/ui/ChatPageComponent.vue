<script setup lang="ts">
import { preferredScrollBehavior } from "../../platform/logic/Viewport";
import UiLanguageSelect from "../../platform/ui/UiLanguageSelect.vue";
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { gatewayLogoUrl } from "../../application/data/BrandAssets";
import { createChatInferenceStore } from "../stores/ChatInferenceStore";
import { chatGreeting } from "../logic/ChatHistoryLogic";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import ChatConversationListComponent from "./consumer/ChatConversationListComponent.vue";
import ChatModelSelectorComponent from "./consumer/ChatModelSelectorComponent.vue";
import ChatComposerComponent from "./consumer/ChatComposerComponent.vue";
import ChatUserMessageComponent from "./consumer/ChatUserMessageComponent.vue";
import ChatAssistantMessageComponent from "./consumer/ChatAssistantMessageComponent.vue";
import ChatComparisonComponent from "./consumer/ChatComparisonComponent.vue";
import "./consumer/ChatLayoutStyles.css";
import "./consumer/ChatModelSelectorStyles.css";
import "./consumer/ChatConversationStyles.css";
import "./consumer/ChatMessageStyles.css";
import "./chat/PlaygroundChatStyles.css";
import "./chat/PlaygroundMessageStyles.css";
const route = useRoute(),
	router = useRouter(),
	auth = useAuthenticationStore(),
	store = createChatInferenceStore(navigate, auth.state.session),
	state = store.state,
	collapsed = ref(false),
	/** Phones show the conversation rail as an overlay drawer instead of a fixed column. */
	mobileOpen = ref(false),
	bannerDismissed = ref(false),
	messages = ref<HTMLElement>(),
	showScroll = ref(false),
	scrollLock = ref<number | null>(null);
const greeting = computed(() => {
		const session = auth.state.session,
			name = session?.user_email?.split("@")[0] ?? session?.user_id ?? "";
		return name ? t("{greeting}, {name}", { greeting: t(chatGreeting()), name }) : t(chatGreeting());
	}),
	blank = computed(() => (store.comparison.value ? !state.exchanges.length : !store.history.active.value?.messages.length)),
	dashboard = computed(() => {
		const path = window.location.pathname,
			index = path.indexOf("/ui");
		return index >= 0 ? path.slice(0, index + 3) + "/" : "/";
	}),
	logo = gatewayLogoUrl();
watch(
	() => route.query.id,
	(id) => store.select(typeof id === "string" ? id : null),
	{ immediate: true },
);
watch(
	() => store.history.active.value?.messages,
	async (next, previous) => {
		const count = next?.length ?? 0,
			prior = previous?.length ?? 0;
		await nextTick();
		if (messages.value) {
			if (count > prior) messages.value.scrollTop = messages.value.scrollHeight;
			else if (scrollLock.value !== null) messages.value.scrollTop = scrollLock.value;
		}
	},
);
watch(
	() => state.streaming,
	(value) => (scrollLock.value = value ? (messages.value?.scrollTop ?? 0) : null),
);
function scroll() {
	const el = messages.value;
	if (el) {
		showScroll.value = el.scrollHeight - el.scrollTop - el.clientHeight > 120;
		if (scrollLock.value !== null) scrollLock.value = el.scrollTop;
	}
}
function bottom() {
	if (messages.value) {
		messages.value.scrollTo({ top: messages.value.scrollHeight, behavior: preferredScrollBehavior() });
		if (scrollLock.value !== null) scrollLock.value = messages.value.scrollHeight;
	}
}
/** Legacy links route by ?page=chat. Replacing the query drops that page and cancels the stream. */
function navigate(id: string | null, replace = false) {
	const target = { path: route.path, query: { ...route.query, id: id ?? undefined } };
	void (replace ? router.replace(target) : router.push(target));
}
function select(id: string) {
	mobileOpen.value = false;
	navigate(id);
}
function newChat() {
	mobileOpen.value = false;
	store.newChat();
}
function saveWhenHidden() {
	if (document.hidden) store.history.persist();
}
onMounted(() => {
	document.addEventListener("visibilitychange", saveWhenHidden);
	window.addEventListener("pagehide", store.history.persist);
	void store.load();
});
onBeforeUnmount(() => {
	document.removeEventListener("visibilitychange", saveWhenHidden);
	window.removeEventListener("pagehide", store.history.persist);
	store.dispose();
});
defineExpose({ store });
</script>
<template>
	<div class="chat-page ui-screen ui-screen--row">
		<div v-if="mobileOpen" class="chat-sidebar-backdrop" @click="mobileOpen = false"></div>
		<aside class="chat-sidebar" :class="{ 'is-collapsed': collapsed, 'is-mobile-open': mobileOpen }">
			<header>
				<div v-if="!collapsed"><img :src="logo" alt="LiteLLM" /><strong>LiteLLM</strong></div>
				<UiTooltip :title="collapsed ? t('Expand sidebar') : t('Collapse sidebar')" placement="right"
					><button
						type="button"
						class="chat-sidebar__collapse"
						:aria-label="collapsed ? t('Expand sidebar') : t('Collapse sidebar')"
						@click="collapsed = !collapsed"
					>
						<UiIcon :name="collapsed ? 'MenuUnfoldOutlined' : 'MenuFoldOutlined'" /></button
				></UiTooltip>
				<button type="button" class="chat-sidebar__close" :aria-label="t('Close conversations')" @click="mobileOpen = false">
					<UiIcon name="CloseOutlined" />
				</button>
			</header>
			<nav>
				<UiTooltip :title="collapsed ? t('New chat') : undefined" placement="right"
					><button type="button" @click="newChat">
						<span class="chat-sidebar__nav-icon"><UiIcon name="EditOutlined" /></span
						><span v-if="!collapsed">{{ t("New chat") }}</span>
					</button></UiTooltip
				>
			</nav>
			<hr />
			<nav>
				<UiTooltip :title="collapsed ? t('Back to Developer Console UI') : undefined" placement="right"
					><a :href="dashboard"
						><UiIcon name="ArrowLeftOutlined" /><span v-if="!collapsed">{{ t("Back to Developer Console UI") }}</span></a
					></UiTooltip
				>
			</nav>
			<hr />
			<ChatConversationListComponent
				v-if="!collapsed"
				:history="store.history"
				@select="select"
				@remove="store.remove"
				@new="newChat"
			/>
		</aside>
		<main>
			<header>
				<button
					type="button"
					class="chat-mobile-menu"
					:aria-label="t('Open conversations')"
					:aria-expanded="mobileOpen"
					@click="mobileOpen = true"
				>
					<UiIcon name="MenuUnfoldOutlined" />
				</button>
				<ChatModelSelectorComponent :store="store" /><UiLanguageSelect />
			</header>
			<div v-if="store.history.state.storageUnavailable && !bannerDismissed" class="chat-storage-banner">
				<span>{{ t("Chat history won't be saved in this browser session.") }}</span
				><button type="button" :aria-label="t('Dismiss storage warning')" @click="bannerDismissed = true">×</button>
			</div>
			<div class="chat-page__content">
				<div v-if="blank" class="chat-blank">
					<h1>{{ store.comparison.value ? t("Compare") + " " + state.selected.length + " " + t("models") : greeting }}</h1>
					<p v-if="store.comparison.value">{{ t("Send a message to see responses side-by-side") }}</p>
					<p v-else>{{ t("Chat with 100+ LLMs — authenticate once, use them here.") }}</p>
					<div><ChatComposerComponent :store="store" :in-conversation="false" /></div>
					<div v-if="!store.comparison.value" class="chat-blank__suggestions">
						<button
							v-for="suggestion in ['Write', 'Learn', 'Code', 'Brainstorm']"
							:key="suggestion"
							type="button"
							@click="state.input = suggestion + ': '"
						>
							{{ suggestion }}
						</button>
					</div>
				</div>
				<div
					v-else
					class="chat-conversation"
					:style="{ maxWidth: store.comparison.value ? (state.selected.length >= 3 ? 1200 : 960) + 'px' : '760px' }"
				>
					<div ref="messages" class="chat-conversation__messages" @scroll.passive="scroll">
						<ChatComparisonComponent v-if="store.comparison.value" :store="store" />
						<div v-else class="chat-message-list">
							<template v-for="(message, index) in store.history.active.value?.messages" :key="message.id"
								><ChatUserMessageComponent
									v-if="message.role === 'user'"
									:message="message"
									:streaming="state.streaming"
									@edit="store.edit" /><ChatAssistantMessageComponent
									v-else
									:message="message"
									:streaming="state.streaming"
									:last="index === (store.history.active.value?.messages.length ?? 0) - 1"
							/></template>
						</div>
					</div>
					<button
						v-if="showScroll"
						type="button"
						class="chat-conversation__bottom"
						:aria-label="t('Scroll to bottom')"
						@click="bottom"
					>
						<UiIcon name="DownOutlined" />
					</button>
					<div class="chat-conversation__composer"><ChatComposerComponent :store="store" in-conversation /></div>
				</div>
			</div>
		</main>
	</div>
</template>
