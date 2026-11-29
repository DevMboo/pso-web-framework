<script setup lang="ts">
import { computed, ref, watch, watchEffect } from "vue";
import { RouterLink, useRoute } from "vue-router";
import { useAuth, useBreadcrumbs, useConnectionState, useFei, useNavItems, useSession, useTheme } from "@pso/frontend-vue";
import PsoIcon from "../components/PsoIcon";
import Notifications from "../components/Notifications.vue";

// The global layout. While nobody is signed in (the sign-in page) it renders without navigation.
const session = useSession();
const fei = useFei();
const items = useNavItems();
const crumbs = useBreadcrumbs();
const { theme, setTheme } = useTheme();
const { signOut } = useAuth();
const connection = useConnectionState();
const open = ref(false);
const route = useRoute();
watch(() => route.path, () => { open.value = false; });
watchEffect(() => { const c = crumbs.value; document.title = c.length ? `${c[c.length - 1]!.title} · ${fei.name}` : fei.name; });

// a shell without sign-in (FEI.pso.ts, or `pso frontend:config --env <name> --auth none`) shows its full layout to every visitor
const anonymous = fei.authentication === "none";
const chrome = computed(() => anonymous || session.value.status === "signed-in");
const tone = computed(() => (connection.value === "connected" ? "bg-ok" : connection.value === "idle" || connection.value === "closed" ? "bg-line" : "bg-warn"));
const link = "flex items-center gap-3 rounded-pso px-3 py-2 text-sm font-medium text-muted hover:bg-surface-2 hover:text-fg";
</script>

<template>
  <div class="min-h-screen bg-bg text-fg">
    <div v-if="fei.devTokenBuild" role="note" class="bg-warn px-4 py-1.5 text-center text-xs font-medium text-white">Validation build: sign-in with a pasted development token is enabled. This is not a production configuration.</div>
    <template v-if="!chrome">
      <main id="main"><slot /></main>
    </template>
    <template v-else>
      <a href="#main" class="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-brand focus:px-3 focus:py-2 focus:text-brand-fg">Skip to content</a>
      <header class="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line bg-surface px-4">
        <button type="button" class="rounded p-2 text-muted hover:bg-surface-2 md:hidden" :aria-label="open ? 'Close navigation' : 'Open navigation'" :aria-expanded="open" aria-controls="sidebar" @click="open = !open"><PsoIcon :name="open ? 'x' : 'menu'" /></button>
        <RouterLink to="/" class="flex items-center gap-2 font-semibold"><span class="grid h-7 w-7 place-items-center rounded-md bg-brand text-brand-fg" aria-hidden="true">P</span><span>{{ fei.name.replace(/^fei-/, "") }}</span></RouterLink>
        <nav aria-label="Breadcrumb" class="ml-4 hidden min-w-0 flex-1 md:block">
          <ol class="flex items-center gap-2 text-sm text-muted">
            <li v-for="(c, i) in crumbs" :key="c.path" class="flex min-w-0 items-center gap-2">
              <span v-if="i > 0" aria-hidden="true">/</span>
              <span v-if="i === crumbs.length - 1" aria-current="page" class="truncate font-medium text-fg">{{ c.title }}</span>
              <RouterLink v-else class="truncate hover:text-fg" :to="c.path">{{ c.title }}</RouterLink>
            </li>
          </ol>
        </nav>
        <div class="ml-auto flex items-center gap-3">
          <span class="hidden items-center gap-2 text-xs text-muted sm:flex" :title="`Real-time channel: ${connection}`"><span :class="['h-2 w-2 rounded-full', tone]" aria-hidden="true" /><span>{{ connection === "connected" ? "Live" : connection === "idle" ? "Idle" : connection }}</span></span>
          <button type="button" class="rounded p-2 text-muted hover:bg-surface-2" :aria-label="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'" @click="setTheme(theme === 'dark' ? 'light' : 'dark')"><PsoIcon :name="theme === 'dark' ? 'sun' : 'moon'" /></button>
          <span v-if="!anonymous" class="hidden max-w-40 truncate text-sm text-muted sm:block" :title="session.user?.id">{{ session.user?.name ?? session.user?.id }}</span>
          <button v-if="!anonymous" type="button" class="flex items-center gap-2 rounded-pso border border-line px-3 py-1.5 text-sm hover:bg-surface-2" @click="signOut()"><PsoIcon name="log-out" /><span class="hidden sm:inline">Sign out</span></button>
        </div>
      </header>
      <div class="md:grid md:grid-cols-[14rem_1fr]">
        <aside id="sidebar" :class="[open ? 'block' : 'hidden', 'border-b border-line bg-surface p-3 md:block md:min-h-[calc(100vh-3.5rem)] md:border-b-0 md:border-r']">
          <nav aria-label="Main">
            <ul class="space-y-1">
              <li><RouterLink to="/" :class="link" exact-active-class="bg-surface-2 text-fg"><PsoIcon name="home" />Home</RouterLink></li>
              <li v-for="it in items" :key="it.name">
                <RouterLink :to="it.path" :class="link" active-class="bg-surface-2 text-fg">
                  <PsoIcon :name="it.icon" /><span class="flex-1">{{ it.title }}</span>
                  <span v-if="it.status === 'loading'" class="h-3 w-3 animate-spin rounded-full border-2 border-line border-t-brand" role="status" aria-label="loading" />
                </RouterLink>
              </li>
            </ul>
          </nav>
        </aside>
        <main id="main" class="min-w-0 p-4 md:p-6" tabindex="-1"><slot /></main>
      </div>
    </template>
    <Notifications />
  </div>
</template>
