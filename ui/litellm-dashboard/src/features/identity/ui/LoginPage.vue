<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { nextTick, onMounted, onUnmounted, ref } from "vue";
import { useRouter } from "vue-router";
import UiButton from "../../platform/ui/UiButton.vue";
import { useAuthenticationStore } from "../stores/AuthenticationStore";
import { createLoginPageStore } from "../stores/LoginPageStore";
import "./IdentityStyles.css";
import IdentityPasswordToggle from "./IdentityPasswordToggle.vue";
import IdentityInfoIcon from "./IdentityInfoIcon.vue";
import UiLanguageSelect from "../../platform/ui/UiLanguageSelect.vue";
import ApplicationBrandLogo from "../../application/ui/ApplicationBrandLogo.vue";

const auth = useAuthenticationStore();
const router = useRouter();
const page = createLoginPageStore(auth, (destination, replace = false) => {
	const resolved = new URL(destination, window.location.origin);
	if (resolved.origin !== window.location.origin) window.location.assign(destination);
	else
		void (replace
			? router.replace(resolved.pathname + resolved.search + resolved.hash)
			: router.push(resolved.pathname + resolved.search + resolved.hash));
});
const state = page.state;
onMounted(() => void page.initialize());
onUnmounted(page.dispose);
const form = ref<HTMLFormElement>();
async function submit() {
	await page.submit();
	await nextTick();
	form.value?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
}
</script>

<template>
	<div
		v-if="auth.state.loading || state.loading"
		class="identity-loading ui-screen ui-screen--flow ui-screen--row"
		role="status"
		:aria-label="t('Loading')"
	>
		<div class="identity-loading-brand"><ApplicationBrandLogo class="identity-loading-logo" /></div>
		<div class="identity-loading-progress">
			<span class="identity-spinner identity-spinner--small"></span><span>{{ t("Loading...") }}</span>
		</div>
	</div>
	<div v-else class="identity-login-background ui-screen ui-screen--flow ui-screen--row">
		<main class="identity-login-card">
			<div class="identity-login-stack">
				<div class="identity-login-heading"><ApplicationBrandLogo class="identity-brand-logo" /><UiLanguageSelect /></div>
				<template v-if="auth.state.config?.admin_ui_disabled">
					<div class="identity-alert identity-alert--warning">
						<IdentityInfoIcon class="identity-alert-icon-slot" tone="warning" filled />
						<div>
							<div class="identity-alert-title">{{ t("Admin UI Disabled") }}</div>
							<div class="identity-alert-description">
								<p>
									{{
										t(
											"The Admin UI has been disabled by the administrator. To re-enable it, please update the following environment variable:",
										)
									}}
								</p>
								<p><code>DISABLE_ADMIN_UI=False</code></p>
							</div>
						</div>
					</div>
				</template>
				<template v-else>
					<div class="identity-title">
						<h1>{{ t("Sign in to LiteLLM") }}</h1>
						<p>{{ t("Model gateway dashboard") }}</p>
					</div>
					<div v-if="auth.state.error" class="identity-alert identity-alert--error identity-alert--compact" role="alert">
						<IdentityInfoIcon class="identity-alert-icon-slot" tone="error" filled />
						<div>{{ auth.state.error }}</div>
					</div>
					<form ref="form" class="identity-form" novalidate @submit.prevent="submit">
						<div
							v-if="auth.state.config?.is_control_plane && auth.state.config.workers?.length"
							class="identity-form-item identity-worker-field"
						>
							<label for="login-worker">{{ t("Worker") }}</label>
							<select id="login-worker" v-model="state.selectedWorkerId" class="identity-input identity-input--large">
								<option value="" disabled>{{ t("Choose a worker to connect to") }}</option>
								<option v-for="worker in auth.state.config.workers" :key="worker.worker_id" :value="worker.worker_id">
									{{ worker.name }}
								</option>
							</select>
						</div>
						<div class="identity-form-item" :class="{ 'identity-form-item--error': state.usernameError }">
							<label for="login-username">{{ t("Username") }}</label>
							<input
								id="login-username"
								:aria-describedby="state.usernameError ? 'error-username' : undefined"
								v-model="state.username"
								class="identity-input identity-input--large"
								:placeholder="t('Enter your username')"
								autocomplete="username"
								:disabled="auth.state.pending"
								:aria-invalid="Boolean(state.usernameError)"
								@input="state.usernameError = false"
							/>
							<div v-if="state.usernameError" class="identity-field-error" role="alert" id="error-username">
								{{ t("Please enter your username") }}
							</div>
						</div>
						<div class="identity-form-item" :class="{ 'identity-form-item--error': state.passwordError }">
							<label for="login-password">{{ t("Password") }}</label>
							<div class="identity-password">
								<input
									id="login-password"
									:aria-describedby="state.passwordError ? 'error-password' : undefined"
									v-model="state.password"
									class="identity-input identity-input--large"
									:type="state.showPassword ? 'text' : 'password'"
									:placeholder="t('Enter your password')"
									autocomplete="current-password"
									:disabled="auth.state.pending"
									:aria-invalid="Boolean(state.passwordError)"
									@input="state.passwordError = false"
								/><IdentityPasswordToggle v-model:visible="state.showPassword" size="large" />
							</div>
							<div v-if="state.passwordError" class="identity-field-error" role="alert" id="error-password">
								{{ t("Please enter your password") }}
							</div>
						</div>
						<div class="identity-form-item">
							<UiButton
								variant="primary"
								size="large"
								class="identity-full-width"
								type="submit"
								:loading="auth.state.pending"
								:disabled="auth.state.pending"
								>{{ auth.state.pending ? t("Logging in...") : t("Sign in") }}</UiButton
							>
						</div>
					</form>
					<details class="identity-help">
						<summary>{{ t("Sign-in help") }}</summary>
						<p>
							{{ t("By default, Username is") }} <code>admin</code> {{ t("and Password is your set LiteLLM Proxy") }}
							<code>MASTER_KEY</code>.
						</p>
						<a href="https://docs.litellm.ai/docs/proxy/ui" target="_blank" rel="noopener noreferrer">{{
							t("Check the documentation")
						}}</a>
					</details>
				</template>
			</div>
		</main>
	</div>
</template>
