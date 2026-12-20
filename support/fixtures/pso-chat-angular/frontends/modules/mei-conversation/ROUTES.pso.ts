import { defineFrontendRoutes } from "@pso/frontend";

// Routes are relative to the path the FEI mounts this microfrontend at ("/conversation").
export default defineFrontendRoutes({
  routes: [
    { path: "/", page: "./src/pages/home.page.ts", title: "Conversation" },
    { path: "/:roomId", page: "./src/pages/room.page.ts", title: "Room" },
  ],
});
