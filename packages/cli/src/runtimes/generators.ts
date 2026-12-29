import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NAME_PATTERNS } from "@pso/core";
import { CliError } from "../fsx.ts";
import { camel, pascal } from "../templates.ts";
import type { NativeRuntime } from "./integrations.ts";
import { NESTJS_MAKE } from "./nestjs-kinds.ts";

/**
 * `pso make:<kind>` for the runtimes that follow their framework's own conventions. Each kind produces what a developer of that framework
 * would write by hand, where that framework puts it; a kind with no meaning in a framework is refused before anything is written (with the
 * framework's own way to do it). Generated code contains structure, never business logic.
 */
export const NATIVE_MAKE: Readonly<Record<NativeRuntime, Readonly<Record<string, string>>>> = {
  dotnet: { controller: "an [ApiController] in Controllers/", service: "a scoped service class in Services/", dto: "request / response records in Contracts/", entity: "an entity class in Domain/ (map it in the DbContext)", middleware: "an ASP.NET Core middleware in Middleware/", "dispatch-handler": "an IDispatchHandler<T> in Dispatch/" },
  laravel: { controller: "a controller in app/Http/Controllers", request: "a Form Request in app/Http/Requests", resource: "an API Resource in app/Http/Resources", dto: "a Form Request and an API Resource", entity: "an Eloquent model in app/Models", service: "a service class in app/Services", middleware: "a middleware in app/Http/Middleware", "dispatch-handler": "a Dispatch handler in app/Dispatch" },
  fastapi: { controller: "an APIRouter module in app/routers", dto: "Pydantic schemas in app/schemas", entity: "a SQLAlchemy model in app/models", service: "a service module in app/services", middleware: "an ASGI middleware in app/middleware", "dispatch-handler": "a Dispatch handler in app/dispatch" },
  rust: { controller: "routes.rs and controller.rs in src/modules/<name>/ (declared, and added to src/app/routes.rs)", dto: "a request body with its rules in src/modules/<name>/request.rs", entity: "a row type in src/modules/<name>/model.rs", service: "the rules in src/modules/<name>/service.rs (with its repository.rs)", repository: "the SQL in src/modules/<name>/repository.rs" },
  nestjs: NESTJS_MAKE,
  django: { controller: "a DRF view set in <app>/views.py", dto: "a DRF serializer in <app>/serializers.py", entity: "a Django model in <app>/models.py", service: "a services module of the app", middleware: "a Django middleware in <app>/middleware.py", "dispatch-handler": "a Dispatch handler in <app>/handlers.py", app: "a Django application (startapp layout)" },
};

const NOT_HERE: Readonly<Record<string, string>> = {
  repository: "the framework's ORM already is the repository (DbContext / Eloquent / SQLAlchemy session / Django manager): query it from a service",
  port: "ports and adapters are the 0.1 Spring layout", adapter: "ports and adapters are the 0.1 Spring layout", mapper: "map in the DTO / resource / schema / serializer of the framework",
  guard: "authorization is declared on the endpoint (scopes / roles) with PSO's integration", filter: "use make:middleware", config: "configuration comes from the PSO environment and the framework's own settings",
};

export interface NativeMakeOpts { route?: string; app?: string }

const snake = (kebab: string): string => kebab.replace(/-/g, "_");
const plural = (s: string): string => (s.endsWith("s") ? s : s.endsWith("y") ? `${s.slice(0, -1)}ies` : `${s}s`);

function dotnetProject(root: string): string {
  const slnx = existsSync(root) ? readdirSync(root).find((f) => f.endsWith(".slnx")) : undefined;
  const m = slnx ? /src\/([A-Za-z0-9_.]+)\//.exec(readFileSync(join(root, slnx), "utf8")) : null;
  if (!m) throw new CliError("This is not a PSO .NET service (no solution with a project under src/)");
  return m[1]!;
}

function djangoApp(root: string, opts: NativeMakeOpts): string {
  if (opts.app) { if (!/^[a-z][a-z0-9_]*$/.test(opts.app)) throw new CliError(`Invalid --app "${opts.app}"`, "A Django application name is a Python identifier (orders, billing_core)"); return opts.app; }
  const apps = readdirSync(root).filter((d) => existsSync(join(root, d, "apps.py")));
  if (apps.length === 1) return apps[0]!;
  throw new CliError(apps.length ? `Several Django applications: ${apps.join(", ")}` : "No Django application yet", apps.length ? "Choose one with --app <name>" : "Create one: pso make:app <name> --service <service>");
}

export function nativeMakeFiles(runtime: NativeRuntime, kind: string, rawName: string, root: string, opts: NativeMakeOpts = {}): Record<string, string> {
  const kinds = NATIVE_MAKE[runtime];
  if (!(kind in kinds)) {
    const why = NOT_HERE[kind];
    throw new CliError(`make:${kind} is not available for a ${runtime} service${why ? `: ${why}` : ""}`, `Available: ${Object.keys(kinds).map((k) => `make:${k}`).join(", ")}`);
  }
  const name = rawName.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  if (!NAME_PATTERNS.kebab.test(name)) throw new CliError(`Invalid name "${rawName}"`, "Use kebab-case, e.g. customer-orders");
  const P = pascal(name);
  const route = opts.route ?? `/${plural(name)}`;
  if (!/^\/[a-z0-9/_{}-]*$/.test(route)) throw new CliError(`Invalid route "${route}"`);
  switch (runtime) {
    case "dotnet": {
      const proj = dotnetProject(root);
      const base = `src/${proj}`;
      switch (kind) {
        case "controller": return { [`${base}/Controllers/${P}Controller.cs`]: `using Microsoft.AspNetCore.Mvc;\nusing Pso.Security;\n\nnamespace ${proj}.Controllers;\n\n/// <summary>${P} endpoints (under the service prefix). Every action declares the scopes it needs; business rules belong in a service.</summary>\n[ApiController]\n[Route("${route.slice(1)}")]\npublic sealed class ${P}Controller : ControllerBase\n{\n    [HttpGet]\n    [RequireScopes("${plural(name)}:read")]\n    public IActionResult List() => Ok(Array.Empty<object>());\n}\n` };
        case "service": return { [`${base}/Services/${P}Service.cs`]: `namespace ${proj}.Services;\n\n/// <summary>Business rules of ${name}. Register it in Program.cs: builder.Services.AddScoped&lt;${P}Service&gt;();</summary>\npublic sealed class ${P}Service\n{\n}\n` };
        case "dto": return { [`${base}/Contracts/${P}Contracts.cs`]: `using System.ComponentModel.DataAnnotations;\n\nnamespace ${proj}.Contracts;\n\n/// <summary>The request body; validation attributes answer 400 validation_failed with the field names.</summary>\npublic sealed record ${P}Request([property: Required, StringLength(120, MinimumLength = 1)] string Name);\n\n/// <summary>What the API returns.</summary>\npublic sealed record ${P}Response(Guid Id, string Name);\n` };
        case "entity": return { [`${base}/Domain/${P}.cs`]: `namespace ${proj}.Domain;\n\n/// <summary>Map it in the DbContext (OnModelCreating), then: pso make:migration add-${name} --service &lt;service&gt;.</summary>\npublic sealed class ${P}\n{\n    public Guid Id { get; set; }\n    public DateTime CreatedAt { get; set; }\n    public DateTime UpdatedAt { get; set; }\n}\n` };
        case "middleware": return { [`${base}/Middleware/${P}Middleware.cs`]: `namespace ${proj}.Middleware;\n\n/// <summary>Add it to the pipeline in Program.cs after app.UsePso(): app.UseMiddleware&lt;${P}Middleware&gt;();</summary>\npublic sealed class ${P}Middleware(RequestDelegate next)\n{\n    public async Task InvokeAsync(HttpContext context)\n    {\n        await next(context);\n    }\n}\n` };
        case "dispatch-handler": return { [`${base}/Dispatch/${P}Handler.cs`]: `using Pso.Dispatch;\n\nnamespace ${proj}.Dispatch;\n\n/// <summary>The payload of the event (camelCase JSON properties).</summary>\npublic sealed record ${P}(string Id);\n\n/// <summary>Consumer of a PSO Dispatch event: pso.AddHandler&lt;${P}Handler, ${P}&gt;("&lt;event.name&gt;") in Program.cs. Delivery is at least once: make it idempotent.</summary>\npublic sealed class ${P}Handler(ILogger<${P}Handler> log) : IDispatchHandler<${P}>\n{\n    public Task HandleAsync(${P} payload, ConsumeContext context, CancellationToken ct)\n    {\n        log.LogInformation("handled {Event} {Id}", context.Envelope.Type, context.Envelope.Id);\n        return Task.CompletedTask;\n    }\n}\n` };
      }
      break;
    }
    case "laravel": {
      const req = `<?php\n\nnamespace App\\Http\\Requests;\n\nuse Illuminate\\Foundation\\Http\\FormRequest;\n\n/** Validated before the controller runs; access was already decided by pso.auth / pso.scopes. */\nclass ${P}Request extends FormRequest\n{\n    public function rules(): array\n    {\n        return ['name' => ['required', 'string', 'min:1', 'max:120']];\n    }\n}\n`;
      const res = `<?php\n\nnamespace App\\Http\\Resources;\n\nuse Illuminate\\Http\\Request;\nuse Illuminate\\Http\\Resources\\Json\\JsonResource;\n\nclass ${P}Resource extends JsonResource\n{\n    public static $wrap = null;\n\n    public function toArray(Request $request): array\n    {\n        return ['id' => $this->id, 'name' => $this->name];\n    }\n}\n`;
      switch (kind) {
        case "controller": return { [`app/Http/Controllers/${P}Controller.php`]: `<?php\n\nnamespace App\\Http\\Controllers;\n\nuse Illuminate\\Http\\JsonResponse;\n\n/** ${P} endpoints. Register them in routes/api.php inside a group with ->middleware('pso.scopes:${plural(name)}:read'). */\nclass ${P}Controller\n{\n    public function index(): JsonResponse\n    {\n        return new JsonResponse([]);\n    }\n}\n` };
        case "request": return { [`app/Http/Requests/${P}Request.php`]: req };
        case "resource": return { [`app/Http/Resources/${P}Resource.php`]: res };
        case "dto": return { [`app/Http/Requests/${P}Request.php`]: req, [`app/Http/Resources/${P}Resource.php`]: res };
        case "entity": return { [`app/Models/${P}.php`]: `<?php\n\nnamespace App\\Models;\n\nuse Illuminate\\Database\\Eloquent\\Concerns\\HasUuids;\nuse Illuminate\\Database\\Eloquent\\Model;\n\n/** Its table comes from a migration: pso make:migration create-${plural(name)}-table --service <service>. */\nclass ${P} extends Model\n{\n    use HasUuids;\n\n    protected $table = '${snake(plural(name))}';\n    protected $fillable = ['name'];\n}\n` };
        case "service": return { [`app/Services/${P}Service.php`]: `<?php\n\nnamespace App\\Services;\n\n/** Business rules of ${name}; injected into controllers by Laravel's container. */\nclass ${P}Service\n{\n}\n` };
        case "middleware": return { [`app/Http/Middleware/${P}.php`]: `<?php\n\nnamespace App\\Http\\Middleware;\n\nuse Closure;\nuse Illuminate\\Http\\Request;\nuse Symfony\\Component\\HttpFoundation\\Response;\n\n/** Attach it to routes with ->middleware(${P}::class) (PSO's own middleware always runs first). */\nclass ${P}\n{\n    public function handle(Request $request, Closure $next): Response\n    {\n        return $next($request);\n    }\n}\n` };
        case "dispatch-handler": return { [`app/Dispatch/${P}Handler.php`]: `<?php\n\nnamespace App\\Dispatch;\n\nuse Pso\\Dispatch\\ConsumeContext;\n\n/**\n * Consumer of a PSO Dispatch event, run by php artisan pso:work. Register it in AppServiceProvider::boot():\n *   $this->app->make(\\Pso\\Laravel\\Handlers::class)->on('<event.name>', ${P}Handler::class);\n * Delivery is at least once: make it idempotent.\n */\nclass ${P}Handler\n{\n    public function handle(object $payload, ConsumeContext $ctx): void\n    {\n    }\n}\n` };
      }
      break;
    }
    case "fastapi": {
      const s = snake(name);
      switch (kind) {
        case "controller": return { [`app/routers/${s}.py`]: `"""${P} endpoints. Include it in app/main.py: app.include_router(${s}.router, prefix=pso.prefix)."""\n\nfrom fastapi import APIRouter, Depends\n\nfrom pso_fastapi import require\n\nrouter = APIRouter(prefix="${route}", tags=["${s}"])\n\n\n@router.get("", dependencies=[Depends(require("${plural(name)}:read"))])\nasync def list_${snake(plural(name))}() -> list[dict[str, str]]:\n    return []\n` };
        case "dto": return { [`app/schemas/${s}.py`]: `from pydantic import BaseModel, ConfigDict, Field\n\n\nclass ${P}Request(BaseModel):\n    model_config = ConfigDict(extra="forbid")\n    name: str = Field(min_length=1, max_length=120)\n\n\nclass ${P}Response(BaseModel):\n    model_config = ConfigDict(from_attributes=True)\n    id: str\n    name: str\n` };
        case "entity": return { [`app/models/${s}.py`]: `import uuid\nfrom datetime import datetime\n\nfrom sqlalchemy import DateTime, String, Uuid\nfrom sqlalchemy.orm import Mapped, mapped_column\n\nfrom app.db import Base\n\n\nclass ${P}(Base):\n    """Its table comes from a migration: pso make:migration create-${plural(name)} --service <service>."""\n\n    __tablename__ = "${snake(plural(name))}"\n    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)\n    name: Mapped[str] = mapped_column(String(120))\n    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))\n` };
        case "service": return { [`app/services/${s}_service.py`]: `from sqlalchemy.ext.asyncio import AsyncSession\n\n\nclass ${P}Service:\n    """Business rules of ${name}; construct it from a route dependency with the request's session."""\n\n    def __init__(self, session: AsyncSession) -> None:\n        self.s = session\n` };
        case "middleware": return { [`app/middleware/${s}.py`]: `"""An ASGI middleware. Add it in app/main.py after pso.install(app): app.add_middleware(${P}Middleware)."""\n\nfrom typing import Any\n\n\nclass ${P}Middleware:\n    def __init__(self, app: Any) -> None:\n        self.app = app\n\n    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:\n        await self.app(scope, receive, send)\n`, "app/middleware/__init__.py": "" };
        case "dispatch-handler": return { [`app/dispatch/${s}.py`]: `"""Consumer of a PSO Dispatch event. Import this module in app/main.py; it registers itself on the application's PSO instance.\nDelivery is at least once: make it idempotent."""\n\nfrom pso.dispatch import ConsumeContext\n\nfrom app.main import pso\n\n\n@pso.handler("<event.name>")\nasync def on_${s}(payload: dict, ctx: ConsumeContext) -> None:\n    pass\n` };
      }
      break;
    }
    case "rust": {
      const m = snake(name);
      return rustFiles(root, kind, m, P, route, plural(name), snake(plural(name)));
    }
    case "django": {
      if (kind === "app") {
        const a = snake(name);
        return { [`${a}/__init__.py`]: "", [`${a}/apps.py`]: `from django.apps import AppConfig\n\n\nclass ${P}Config(AppConfig):\n    name = "${a}"\n    default_auto_field = "django.db.models.BigAutoField"\n`, [`${a}/models.py`]: "from django.db import models  # noqa: F401\n", [`${a}/migrations/__init__.py`]: "", [`${a}/urls.py`]: `from rest_framework.routers import SimpleRouter\n\nrouter = SimpleRouter(trailing_slash=False)\nurlpatterns = router.urls\n`, [`${a}/tests/__init__.py`]: "" };
      }
      const a = djangoApp(root, opts);
      switch (kind) {
        case "controller": return { [`${a}/views_${snake(name)}.py`]: `"""${P} endpoints. Register the view set in ${a}/urls.py: router.register("${plural(name)}", ${P}ViewSet, basename="${snake(name)}")."""\n\nfrom rest_framework import viewsets\nfrom rest_framework.request import Request\nfrom rest_framework.response import Response\n\nfrom pso_django.drf import require\n\n\nclass ${P}ViewSet(viewsets.ViewSet):\n    def get_permissions(self):  # type: ignore[no-untyped-def]\n        return [require("${plural(name)}:read" if self.action in ("list", "retrieve") else "${plural(name)}:write")()]\n\n    def list(self, request: Request) -> Response:\n        return Response([])\n` };
        case "dto": return { [`${a}/serializers_${snake(name)}.py`]: `from rest_framework import serializers\n\n\nclass ${P}Serializer(serializers.Serializer):\n    name = serializers.CharField(min_length=1, max_length=120)\n` };
        case "entity": return { [`${a}/models_${snake(name)}.py`]: `import uuid\n\nfrom django.db import models\n\n\nclass ${P}(models.Model):\n    """Import it in ${a}/models.py, then: pso make:migration add-${name} --service <service>."""\n\n    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)\n    name = models.CharField(max_length=120)\n    created_at = models.DateTimeField(auto_now_add=True)\n\n    class Meta:\n        db_table = "${snake(plural(name))}"\n        app_label = "${a}"\n` };
        case "service": return { [`${a}/services_${snake(name)}.py`]: `"""Business rules of ${name}: plain functions over the ORM, called from the views."""\n` };
        case "middleware": return { [`${a}/middleware.py`]: `from collections.abc import Callable\n\nfrom django.http import HttpRequest, HttpResponse\n\n\nclass ${P}Middleware:\n    """Add "${a}.middleware.${P}Middleware" to MIDDLEWARE after pso_django.middleware.PsoMiddleware."""\n\n    def __init__(self, get_response: Callable[[HttpRequest], HttpResponse]) -> None:\n        self.get_response = get_response\n\n    def __call__(self, request: HttpRequest) -> HttpResponse:\n        return self.get_response(request)\n` };
        case "dispatch-handler": return { [`${a}/handlers.py`]: `"""PSO Dispatch consumers of the ${a} application, run by python manage.py pso_worker. Delivery is at least once: make them idempotent."""\n\nfrom pso.dispatch import ConsumeContext\nfrom pso_django.dispatch import handler\n\n\n@handler("<event.name>")\ndef on_${snake(name)}(payload: dict, ctx: ConsumeContext) -> None:\n    pass\n` };
      }
      break;
    }
  }
  throw new CliError(`make:${kind} is not available for a ${runtime} service`);
}

/**
 * What a new Django application needs besides its own files, so that it runs: its name in INSTALLED_APPS, its urls.py under the service
 * prefix in config/urls.py, and its folder in the image (Dockerfile). Returns the files that change; an entry already present is left as is.
 */
export function djangoAppRegistration(root: string, app: string): Record<string, string> {
  const out: Record<string, string> = {};
  const edit = (rel: string, change: (text: string, nl: string) => string | undefined): void => {
    const f = join(root, ...rel.split("/"));
    if (!existsSync(f)) return;
    const text = readFileSync(f, "utf8");
    const next = change(text, text.includes("\r\n") ? "\r\n" : "\n");
    if (next !== undefined && next !== text) out[rel] = next;
  };
  // inserts a line before the closing bracket of the list assigned to `name`
  const appendToList = (t: string, nl: string, name: string, line: string): string | undefined => {
    const m = new RegExp(`^${name}\\s*=\\s*\\[[^\\]]*\\]`, "m").exec(t);
    if (!m) return undefined;
    const close = m.index + m[0].length - 1;
    let before = t.slice(0, close).replace(/[ \t]*$/, "");
    // the last entry needs its comma (a comment at the end of its line stays after it)
    const last = /([^\s,\[])([ \t]*(#[^\n]*)?)(\r?\n?)$/.exec(before);
    if (last) before = `${before.slice(0, last.index)}${last[1]},${last[2]}${last[4]}`;
    return `${before}${before.endsWith("\n") ? "" : nl}${line}${nl}${t.slice(close)}`;
  };
  edit("config/settings.py", (t, nl) => {
    const m = /^INSTALLED_APPS\s*=\s*\[[^\]]*\]/m.exec(t);
    if (!m || new RegExp(`["']${app}["']`).test(m[0])) return undefined;
    return appendToList(t, nl, "INSTALLED_APPS", `    "${app}",`);
  });
  edit("config/urls.py", (t, nl) => {
    if (t.includes(`include("${app}.urls")`)) return undefined;
    return appendToList(t, nl, "urlpatterns", `    path(f"{_prefix}/" if _prefix else "", include("${app}.urls")),`);
  });
  edit("Dockerfile", (t, nl) => {
    if (new RegExp(`^COPY ${app} ${app}\\s*$`, "m").test(t)) return undefined;
    const m = /^COPY config config[^\n]*\n/m.exec(t);
    if (!m) return undefined;
    const at = m.index + m[0].length;
    return `${t.slice(0, at)}COPY ${app} ${app}${nl}${t.slice(at)}`;
  });
  return out;
}

// Rust: a feature is a folder of src/modules/<name>/ with one file per role (the layout of the reference products module): routes.rs
// (paths and scopes), controller.rs (HTTP in and out), request.rs, model.rs, service.rs (rules) and repository.rs (SQL). The code passes
// the template's lint gate (clippy::all denied, pedantic warned, -D warnings in pso build); rustModuleRegistration declares it.
const words = (m: string): string => m.replace(/_/g, " ");

const rustRoutes = (m: string, route: string, scope: string): string => `//! The paths of ${words(m)} and who may call each one. The handlers are in \`controller\`. The table is checked when it compiles:
//! add a row per route, and a scope to \`scopes = [...]\` before a row uses it.

use pso::Router;

use super::controller;
use crate::State;

/// The routes of \`${route}\`.
pub fn routes() -> Router<State> {
    pso::routes! {
        scopes = ["${scope}:read"];

        GET "${route}" scopes("${scope}:read") => controller::list,
    }
}
`;
const rustController = (m: string): string => `//! The HTTP side of ${words(m)}: each handler reads the request, asks the service, and answers. No rule and no SQL lives here.

use std::sync::Arc;

use pso::json::Value;
use pso::{HandlerResult, Request, Response};

use crate::State;

#[allow(clippy::unused_async, reason = "a handler is async; this one does not wait for anything yet")]
pub(super) async fn list(_state: Arc<State>, _request: Request) -> HandlerResult {
    Ok(Response::ok(&Value::Array(Vec::new())))
}
`;
const rustRequest = (m: string, P: string): string => `//! What a client may send to the ${words(m)} endpoints. Every rule is checked here, and every broken rule is reported at once, on its
//! field.

use pso::{FieldProblem, Json, Problem};

/// The body of a request. A member outside the contract is refused.
#[derive(Clone, Debug, Json)]
pub struct ${P}Request {
    /// 1 to 120 characters.
    pub name: String,
}

impl ${P}Request {
    /// The request with its rules checked and its text trimmed.
    ///
    /// # Errors
    /// \`400 Validation failed\` listing each broken rule on its field.
    pub fn validate(self) -> Result<${P}Request, Problem> {
        let mut errors = Vec::new();
        let name = self.name.trim().to_owned();
        if !(1..=120).contains(&name.chars().count()) {
            errors.push(FieldProblem::new("name", "must have 1 to 120 characters"));
        }
        if errors.is_empty() { Ok(${P}Request { name }) } else { Err(Problem::validation(errors)) }
    }
}
`;
const rustModel = (m: string, P: string, table: string): string => `//! What the API returns: a ${words(m)}. Its table comes from a migration: \`pso make:migration create-${table.replace(/_/g, "-")} --service <service>\`.

use pso::data::{DataError, Row};
use pso::{Json, Timestamp, Uuid};

/// A ${words(m)}.
#[derive(Clone, Debug, PartialEq, Eq, Json)]
pub struct ${P} {
    /// The id.
    pub id: Uuid,
    /// The name.
    pub name: String,
    /// When it was created (UTC).
    pub created_at: Timestamp,
}

/// The columns of [\`${P}::from_row\`], in order.
pub const COLUMNS: &str = "id, name, created_at";

impl ${P} {
    /// The ${words(m)} in a row of [\`COLUMNS\`] (table \`${table}\`).
    ///
    /// # Errors
    /// When a column does not have the expected type.
    pub fn from_row(row: &Row) -> Result<${P}, DataError> {
        Ok(${P} { id: row.get("id")?, name: row.get("name")?, created_at: row.get("created_at")? })
    }
}
`;
const rustService = (m: string): string => `//! The rules of ${words(m)}: what may be done, and what a missing one means. The SQL is the repository's.

use pso::{Pool, Problem, Uuid};

use super::repository;

/// Succeeds when the ${words(m)} exists.
///
/// # Errors
/// \`404\` when it does not exist; the database problems otherwise.
pub async fn require(db: &Pool, id: Uuid) -> Result<(), Problem> {
    let mut db = db.get().await?;
    if repository::exists(&mut db, id).await? { Ok(()) } else { Err(Problem::not_found().detail(format!("${words(m)} {id} does not exist"))) }
}
`;
const rustRepository = (m: string, table: string): string => `//! The SQL of ${words(m)}: each function is one statement over PostgreSQL, and says what the database said; what that means is the
//! service's call. Every value travels as a bound parameter (\`$1\`, \`$2\`...), never inside the SQL text.

use pso::Uuid;
use pso::data::{Connection, DataError};

/// Whether the ${words(m)} exists.
///
/// # Errors
/// The database error.
pub async fn exists(db: &mut Connection, id: Uuid) -> Result<bool, DataError> {
    Ok(db.query_opt("SELECT 1 FROM ${table} WHERE id = $1", &[&id]).await?.is_some())
}
`;

function rustFiles(root: string, kind: string, m: string, P: string, route: string, scope: string, table: string): Record<string, string> {
  if (!existsSync(join(root, "src", "modules", "mod.rs"))) throw new CliError("This Rust service does not have the modules layout (src/modules/mod.rs)", "Create the service again with pso create service <name> --runtime rust --experimental, or add src/modules/mod.rs and declare it in src/lib.rs");
  const dir = `src/modules/${m}`;
  switch (kind) {
    case "controller": return { [`${dir}/routes.rs`]: rustRoutes(m, route, scope), [`${dir}/controller.rs`]: rustController(m) };
    case "dto": return { [`${dir}/request.rs`]: rustRequest(m, P) };
    case "entity": return { [`${dir}/model.rs`]: rustModel(m, P, table) };
    // the service asks the repository: it comes too, unless the module has one already
    case "service": return { [`${dir}/service.rs`]: rustService(m), ...(existsSync(join(root, dir, "repository.rs")) ? {} : { [`${dir}/repository.rs`]: rustRepository(m, table) }) };
    case "repository": return { [`${dir}/repository.rs`]: rustRepository(m, table) };
  }
  throw new CliError(`make:${kind} is not available for a rust service`);
}

/**
 * What new files of src/modules/<m>/ need so that they compile and serve: `pub mod <file>;` in the module's mod.rs (created when new),
 * `pub mod <m>;` in src/modules/mod.rs, and for routes, `pub use routes::routes;` and the module's routes in the route table
 * (src/app/routes.rs). Returns the files that change; a declaration already present is left as is.
 */
export function rustModuleRegistration(root: string, files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const read = (rel: string): string | undefined => { const f = join(root, ...rel.split("/")); return out[rel] ?? (existsSync(f) ? readFileSync(f, "utf8") : undefined); };
  // `pub mod name;` among the module's sorted declarations (after the doc comment when there are none yet)
  const declare = (text: string, name: string): string => {
    const nl = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    if (lines.some((l) => new RegExp(`^pub mod ${name};`).test(l))) return text;
    const mods = lines.map((l, i) => ({ i, n: /^pub mod (\w+);/.exec(l)?.[1] })).filter((x) => x.n !== undefined);
    const next = mods.find((x) => x.n! > name);
    if (next) lines.splice(next.i, 0, `pub mod ${name};`);
    else if (mods.length) lines.splice(mods[mods.length - 1]!.i + 1, 0, `pub mod ${name};`);
    else {
      let end = lines.findIndex((l) => !l.startsWith("//!"));
      if (end < 0) end = lines.length;
      lines.splice(end, 0, "", `pub mod ${name};`);
    }
    return lines.join(nl).replace(/(\r?\n)*$/, nl);
  };
  const modules = new Map<string, string[]>();
  for (const rel of Object.keys(files)) {
    const x = /^src\/modules\/(\w+)\/(\w+)\.rs$/.exec(rel);
    if (x && x[2] !== "mod") modules.set(x[1]!, [...(modules.get(x[1]!) ?? []), x[2]!]);
  }
  for (const [m, stems] of modules) {
    const modRel = `src/modules/${m}/mod.rs`;
    let mod = read(modRel) ?? `//! ${m.charAt(0).toUpperCase()}${words(m).slice(1)}: one feature of the service (routes, controller, request, model, service, repository).\n`;
    for (const s of stems) mod = declare(mod, s);
    if (stems.includes("routes") && !/^pub use routes::routes;/m.test(mod)) mod = `${mod.replace(/(\r?\n)*$/, "")}\n\npub use routes::routes;\n`;
    if (mod !== read(modRel)) out[modRel] = mod;
    const all = read("src/modules/mod.rs");
    if (all !== undefined) { const next = declare(all, m); if (next !== all) out["src/modules/mod.rs"] = next; }
    const table = read("src/app/routes.rs");
    const merge = `crate::modules::${m}::routes()`;
    if (stems.includes("routes") && table !== undefined && !table.includes(merge)) {
      const anchor = /^([ \t]*)\(State::new\(/m.exec(table);
      if (anchor) out["src/app/routes.rs"] = `${table.slice(0, anchor.index)}${anchor[1]}let routes = routes.merge(${merge});${table.includes("\r\n") ? "\r\n" : "\n"}${table.slice(anchor.index)}`;
    }
  }
  return out;
}

/** NestJS is left out: its kinds are the orchestrator's commands and the Spring ones, given their NestJS form by nestjs-make.ts. */
export const nativeKinds = (): string[] => [...new Set(Object.entries(NATIVE_MAKE).filter(([r]) => r !== "nestjs").map(([, k]) => k).flatMap((k) => Object.keys(k)))].sort();
export { camel };
