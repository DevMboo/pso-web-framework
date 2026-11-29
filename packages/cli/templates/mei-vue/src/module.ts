import { createMeiModule } from "@pso/frontend-vue";
import mei from "../.pso/generated/mei";
import "./styles/index.css";

// What this microfrontend exposes to its host (a shell of any framework). Routes come from ROUTES.pso.ts; the host owns the browser history
// and the session. Each mount is its own Vue application: add plugins (Pinia, i18n...) with `install(app)`.
export default createMeiModule(mei);
