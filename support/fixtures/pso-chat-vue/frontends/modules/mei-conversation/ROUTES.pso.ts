import { defineFrontendRoutes } from "@pso/frontend";

// Routes are relative to the path the FEI mounts this microfrontend at ("/conversation").
export default defineFrontendRoutes({
  routes: [
    { path: "/", page: "./src/pages/HomePage.vue", title: "Conversation" },
    { path: "/:roomId", page: "./src/pages/RoomPage.vue", title: "Room" },
  ],
});
