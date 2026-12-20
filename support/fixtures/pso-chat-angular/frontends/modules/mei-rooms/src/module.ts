import { createMeiModule } from "@pso/frontend-angular";
import mei from "../.pso/generated/mei";
import { MeiRoot } from "./app/root.component";
import { DeniedPage, NotFoundPage } from "./app/pages";

// What this microfrontend exposes to its host (a shell of any framework). Routes come from ROUTES.pso.ts; the host owns the browser history
// and the session. Each mount is its own Angular application (zoneless, signals): add providers of this domain with `providers: [...]`.
export default createMeiModule({ ...mei, root: MeiRoot, pages: { NotFound: NotFoundPage, Denied: DeniedPage } });
