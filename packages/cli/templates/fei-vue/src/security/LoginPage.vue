<script setup lang="ts">
import { computed, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { safeReturnTo } from "@pso/frontend-client";
import { useAuth, useFei, useSession } from "@pso/frontend-vue";
import PsoIcon from "../components/PsoIcon";

// Sign-in. The provider comes from the runtime configuration: OpenID Connect (Authorization Code + PKCE) or, in development builds only, a pasted token.
const auth = useAuth();
const fei = useFei();
const session = useSession();
const route = useRoute();
const router = useRouter();
const token = ref("");
const error = ref<string | null>(null);
const returnTo = computed(() => safeReturnTo(typeof route.query["returnTo"] === "string" ? route.query["returnTo"] : null));
const expired = computed(() => session.value.status === "expired");
const field = "block w-full rounded-pso border border-line bg-surface px-3 py-2 font-mono text-xs text-fg";
const primary = "inline-flex items-center gap-2 rounded-pso bg-brand px-4 py-2 text-sm font-medium text-brand-fg hover:opacity-90 disabled:opacity-50";

function continueOidc(): void { error.value = null; auth.signIn(returnTo.value).catch((e: Error) => { error.value = e.message; }); }
function useToken(): void {
  try { auth.signInWithToken(token.value); token.value = ""; void router.replace(returnTo.value); }
  catch (e) { error.value = (e as Error).message; }
}
</script>

<template>
  <main class="mx-auto mt-16 w-full max-w-md px-4">
    <div class="rounded-pso border border-line bg-surface p-6">
      <h1 class="text-xl font-semibold">Sign in to {{ fei.name.replace(/^fei-/, "") }}</h1>
      <p v-if="expired" role="alert" class="mt-3 rounded-pso bg-surface-2 p-3 text-sm text-warn">Your session ended. Sign in again to continue.</p>
      <template v-if="auth.kind === 'oidc'">
        <p class="mt-2 text-sm text-muted">You will be redirected to your identity provider.</p>
        <button type="button" :class="[primary, 'mt-6']" :disabled="session.status === 'authenticating'" @click="continueOidc"><PsoIcon name="log-in" /> Continue</button>
      </template>
      <form v-else-if="auth.devTokenAllowed" class="mt-4" @submit.prevent="useToken">
        <label for="dev-token" class="text-sm font-medium">Development token</label>
        <p class="mb-2 text-xs text-muted">Create one with <code>pso dev:token</code> (with <code>pso.infra.json</code>: <code>pso infra:token --user &lt;name&gt;</code>). It is kept in this tab only: closing the tab or signing out ends the session.</p>
        <textarea id="dev-token" v-model="token" rows="5" :class="field" spellcheck="false" autocomplete="off" :aria-describedby="error ? 'login-error' : undefined" />
        <button type="submit" :class="[primary, 'mt-4']" :disabled="!token.trim()"><PsoIcon name="key" /> Start session</button>
      </form>
      <p v-else class="mt-3 text-sm text-muted">Sign-in is not configured for this environment. Ask the operator to publish the authentication settings of the application.</p>
      <p v-if="error || session.error" id="login-error" role="alert" class="mt-4 text-sm text-bad">{{ error ?? session.error }}</p>
    </div>
  </main>
</template>
