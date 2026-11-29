import { startFei } from "@pso/frontend-angular";
import { customMiddlewares, fei, feiRoutes } from "../.pso/generated/fei";
import { AppShell } from "./app/app-shell.component";
import { AuthCallbackPage, ForbiddenPage, MeiOutlet, NotFoundPage } from "./app/shell-pages";
import { LoginPage } from "./security/login.page";

// The whole bootstrap: the framework builds the session, the orchestrator client, the Channels connection, the middleware pipeline and the
// microfrontend loader from FEI.pso.ts. This file only chooses the visual pieces. Microfrontends of any framework render in MeiOutlet.
void startFei({
  fei,
  customMiddlewares,
  feiRoutes,
  shell: AppShell,
  pages: { Login: LoginPage, Forbidden: ForbiddenPage, NotFound: NotFoundPage, AuthCallback: AuthCallbackPage, MeiOutlet },
});
