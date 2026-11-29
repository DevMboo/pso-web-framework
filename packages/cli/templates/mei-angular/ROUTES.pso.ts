import { defineFrontendRoutes } from "@pso/frontend";

// Routes are relative to the path the FEI mounts this microfrontend at (for example "/{{domain}}").
export default defineFrontendRoutes({
  routes: [
    { path: "/", page: "./src/pages/home.page.ts", title: "{{Domain}}" },
    { path: "/:id", page: "./src/pages/detail.page.ts", title: "{{Domain}} details" },
  ],
});
