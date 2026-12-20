import { defineFrontendRoutes } from "@pso/frontend";

// Routes are relative to the path the FEI mounts this microfrontend at ("/rooms"). A room opens in another microfrontend,
// mei-conversation, through the host's navigation: this one never renders a conversation.
export default defineFrontendRoutes({
  routes: [
    { path: "/", page: "./src/pages/HomePage.vue", title: "Rooms" },
  ],
});
