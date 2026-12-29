#!/usr/bin/env node
// The 0.3.0 ecosystem reference workspace, built with the real CLI (only the application parts listed at the end are written here):
//
//   orchestrator  gateway (Node): Products CRUD bound to billing, PSO Channels on the "products" channel
//   services      billing (ASP.NET Core, PostgreSQL)   catalog (Spring Boot, PostgreSQL)   intelligence (FastAPI)   reports (Django)   inventory (Laravel)
//                 all behind mutual TLS from the orchestrator, PSO Dispatch on Redis for every service
//   event         billing publishes billing.product-created (transactional outbox) on channel "products"; catalog, intelligence, reports and
//                 inventory consume it with their own runtime's handler; the gateway relays the channel to signed-in browsers (Channels)
//                 catalog (Spring) then publishes catalog.product-indexed (its outbox; FastAPI consumes) and catalog.product-seen (direct; Laravel consumes)
//   identity      Keycloak (generated realm): ana (products:read, products:write), bob (products:read)
//   shells        fei-ng (Angular) and fei-vu (Vue); in each, one Angular, one Vue and one React microfrontend on the real Products API
//
// Usage: node support/scripts/reference/create-ecosystem-workspace.mjs <parent-dir> [--force] [--no-install]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const PSO = resolve(here, "..", "..", "..", "packages", "cli", "bin", "pso.js");
const parent = resolve(process.argv[2] ?? outputPath("builds", "workspaces"));
const root = join(parent, "eco");
const install = !process.argv.includes("--no-install");
if (existsSync(root)) {
  if (!process.argv.includes("--force")) { console.error(`${root} exists (pass --force to recreate it)`); process.exit(2); }
  rmSync(root, { recursive: true, force: true });
}
mkdirSync(parent, { recursive: true });
const pso = (cwd, ...args) => {
  console.log(`\n$ pso ${args.join(" ")}`);
  const r = spawnSync(process.execPath, [PSO, ...args], { cwd, encoding: "utf8", env: { ...process.env, PSO_NO_BROWSER: "1" } });
  process.stdout.write(r.stdout.split("\n").slice(-6).join("\n")); process.stderr.write(r.stderr);
  if (r.status !== 0) { console.error(`FAILED (exit ${r.status}): pso ${args.join(" ")}`); process.exit(1); }
  return r.stdout;
};
const file = (rel) => join(root, ...rel.split("/"));
const edit = (rel, fn) => { const f = file(rel); const before = readFileSync(f, "utf8"); const after = fn(before); if (after === before) throw new Error(`edit of ${rel} changed nothing`); writeFileSync(f, after); };
const write = (rel, text) => { mkdirSync(dirname(file(rel)), { recursive: true }); writeFileSync(file(rel), text); };
const find = (dir, re) => { for (const n of readdirSync(dir)) { const p = join(dir, n); if (statSync(p).isDirectory()) { const r = find(p, re); if (r) return r; } else if (re.test(n)) return p; } return undefined; };

pso(parent, "create", "workspace", "eco");
pso(root, "create", "service", "billing", "--runtime", "dotnet");
pso(root, "create", "service", "catalog", "--db", "postgres");
pso(root, "create", "service", "intelligence", "--runtime", "fastapi");
pso(root, "create", "service", "reports", "--runtime", "django");
pso(root, "create", "service", "inventory", "--runtime", "laravel");
pso(root, "create", "orchestrator", "gateway", "--runtime", "pso", "--crud-service", "billing");
for (const s of ["billing", "catalog", "intelligence", "reports", "inventory", "gateway"]) pso(root, "dispatch:install", "redis", "--service", s);
pso(root, "channels:enable", "--service", "gateway");
pso(root, "channels:enable", "--service", "billing"); // the .NET service publishes to browsers with its SDK (channels.publish)
pso(root, "make:channel", "products", "products", "--pattern", "products", "--publisher", "billing", "--service", "gateway");
pso(root, "infra:init", "--identity", "keycloak", "--runtime", "docker", "--users", "ana:products:read+products:write,bob:products:read", "--mtls", "billing,catalog,intelligence,reports,inventory");

// the environment of every service: Dispatch on, the Redis address in each runtime's own variable, tracing to the isolated collector of the
// validation (pso-otel on the private network; without it the services trace locally and export nothing)
edit("pso.infra.json", (t) => {
  const c = JSON.parse(t);
  c.redis = { clients: { gateway: ["REDIS_URL"], catalog: ["REDIS_URL"], billing: ["PSO_DISPATCH_REDIS_URL"], intelligence: ["PSO_DISPATCH_REDIS_URL"], reports: ["PSO_DISPATCH_REDIS_URL"], inventory: ["PSO_DISPATCH_REDIS_URL"] } };
  const otel = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://pso-otel:4318" };
  for (const s of ["billing", "catalog", "intelligence", "reports", "inventory"]) c.services[s] = { ...(c.services[s] ?? {}), environment: { PSO_DISPATCH_ENABLED: "true", ...otel, ...(s === "billing" || s === "catalog" ? { PSO_DISPATCH_OUTBOX_ENABLED: "true" } : {}) } };
  c.services.gateway = { ...(c.services.gateway ?? {}), environment: { ...otel } };
  return JSON.stringify(c, null, 2) + "\n";
});
edit("orchestrators/gateway/pso.config.json", (t) => { const c = JSON.parse(t); c.dispatch.enabled = true; return JSON.stringify(c, null, 2) + "\n"; });

// ---- the event, its producer and its consumers: declared and generated with the CLI in every runtime
const fields = ["--fields", "productId:string,sku:string,name:string", "--key", "productId", "--channel", "products"];
pso(root, "make:dispatch-event", "billing.product-created", "--service", "billing", ...fields);
for (const s of ["catalog", "intelligence", "reports", "inventory"]) {
  pso(root, "make:dispatch-event", "billing.product-created", "--service", s, ...fields, "--consume-only");
  pso(root, "make:dispatch-handler", "billing.product-created", "--service", s);
}
// application code in the consumers: one log line each (the SDK's logger adds the trace id of the consumer span)
edit("services/intelligence/app/dispatch/billing_product_created.py", (t) => t.replace("from pso.dispatch import ConsumeContext\n", "import logging\n\nfrom pso.dispatch import ConsumeContext\n").replace("    pass\n", "    logging.getLogger(\"intelligence.products\").info(\"product received\", extra={\"pso\": {\"productId\": payload[\"productId\"]}})\n"));
edit("services/reports/products/handlers.py", (t) => t.replace("from pso.dispatch import ConsumeContext\n", "import logging\n\nfrom pso.dispatch import ConsumeContext\n").replace("    pass\n", "    logging.getLogger(\"reports.products\").info(\"product received\", extra={\"pso\": {\"productId\": payload[\"productId\"]}})\n"));
edit("services/inventory/app/Dispatch/BillingProductCreatedHandler.php", (t) => t.replace("    public function handle(object $payload, ConsumeContext $ctx): void\n    {\n    }", "    public function handle(object $payload, ConsumeContext $ctx): void\n    {\n        \\Illuminate\\Support\\Facades\\Log::info('product received', ['productId' => $payload->productId]);\n    }"));
// application code: billing (.NET) puts the Dispatch event for the other services AND the channel event for browsers in the transactional
// outbox with the product, in the same SaveChanges
edit("services/billing/src/Billing/Services/ProductService.cs", (t) => t.replace("public sealed class ProductService(BillingDbContext db)", "public sealed class ProductService(BillingDbContext db, Pso.EntityFrameworkCore.IPsoOutbox outbox, Pso.Channels.IPsoChannels channels)")
  .replace("        db.Products.Add(p);\n        await SaveAsync(p.Sku, ct);", "        db.Products.Add(p);\n        outbox.Add(\"billing.product-created\", new { productId = p.Id.ToString(), sku = p.Sku, name = p.Name });\n        Pso.EntityFrameworkCore.PsoOutboxChannelExtensions.AddChannelEvent(outbox, channels, \"products\", \"billing.product-created\", new { productId = p.Id.ToString(), sku = p.Sku, name = p.Name });\n        await SaveAsync(p.Sku, ct);"));

// catalog (Spring Boot): OpenTelemetry export is opt-in through the documented starter (operations/observability/observability)
edit("services/catalog/pom.xml", (t) => t.replace("      <artifactId>pso-http-spring-boot-starter</artifactId>\n    </dependency>", "      <artifactId>pso-http-spring-boot-starter</artifactId>\n    </dependency>\n    <dependency>\n      <groupId>com.pso</groupId>\n      <artifactId>pso-observability-starter</artifactId>\n    </dependency>"));

// catalog (Spring Boot) is also a PRODUCER: when it receives billing's product it stores catalog.product-indexed in its transactional outbox
// (consumed by intelligence, FastAPI) and publishes catalog.product-seen directly (consumed by inventory, Laravel). The trace continues
// .NET -> Spring -> Python / PHP through the W3C trace context of the envelopes
pso(root, "dispatch:outbox", "--service", "catalog");
const catalogFields = ["--fields", "productId:string,sku:string", "--key", "productId", "--channel", "catalog"];
pso(root, "make:dispatch-event", "catalog.product-indexed", "--service", "catalog", ...catalogFields);
pso(root, "make:dispatch-event", "catalog.product-seen", "--service", "catalog", ...catalogFields);
pso(root, "make:dispatch-event", "catalog.product-indexed", "--service", "intelligence", ...catalogFields, "--consume-only");
pso(root, "make:dispatch-handler", "catalog.product-indexed", "--service", "intelligence");
pso(root, "make:dispatch-event", "catalog.product-seen", "--service", "inventory", ...catalogFields, "--consume-only");
pso(root, "make:dispatch-handler", "catalog.product-seen", "--service", "inventory");
const SPRING_IMPORTS = [
  "import com.pso.dispatch.PsoDispatch;",
  "import com.pso.dispatch.PsoEventHandler;",
  "import com.pso.spring.autoconfigure.dispatch.Outbox;",
  "import java.util.Map;",
  "import org.slf4j.Logger;",
  "import org.slf4j.LoggerFactory;",
  "import org.springframework.transaction.PlatformTransactionManager;",
  "import org.springframework.transaction.support.TransactionTemplate;",
  ""].join("\n");
const SPRING_FIELDS = [
  "public class BillingProductCreatedHandler {",
  "",
  "    private static final Logger LOG = LoggerFactory.getLogger(BillingProductCreatedHandler.class);",
  "    private final Outbox outbox;",
  "    private final PsoDispatch dispatch;",
  "    private final TransactionTemplate tx;",
  "",
  "    public BillingProductCreatedHandler(Outbox outbox, PsoDispatch dispatch, PlatformTransactionManager transactions) {",
  "        this.outbox = outbox;",
  "        this.dispatch = dispatch;",
  "        this.tx = new TransactionTemplate(transactions);",
  "    }",
  ""].join("\n");
const SPRING_BODY = [
  "        LOG.info(\"product received productId={}\", event.productId());",
  "        Map<String, Object> indexed = Map.of(\"productId\", event.productId(), \"sku\", event.sku());",
  "        tx.executeWithoutResult(s -> outbox.publish(\"catalog.product-indexed\", indexed)); // in one transaction with the catalog's own data",
  "        dispatch.publish(\"catalog.product-seen\", indexed);",
  ""].join("\n");
edit("services/catalog/src/main/java/com/pso/catalog/application/event/BillingProductCreatedHandler.java", (t) => t
  .replace("import com.pso.dispatch.PsoEventHandler;\n", SPRING_IMPORTS)
  .replace("public class BillingProductCreatedHandler {\n", SPRING_FIELDS)
  .replace("        // idempotent work; ctx.attempt() is 1 on the first try\n", SPRING_BODY));
edit("services/intelligence/app/dispatch/catalog_product_indexed.py", (t) => t.replace("from pso.dispatch import ConsumeContext\n", "import logging\n\nfrom pso.dispatch import ConsumeContext\n")
  .replace("    pass\n", "    logging.getLogger(\"intelligence.catalog\").info(\"product indexed\", extra={\"pso\": {\"productId\": payload[\"productId\"]}})\n"));
edit("services/inventory/app/Dispatch/CatalogProductSeenHandler.php", (t) => t.replace("    public function handle(object $payload, ConsumeContext $ctx): void\n    {\n    }",
  "    public function handle(object $payload, ConsumeContext $ctx): void\n    {\n        \\Illuminate\\Support\\Facades\\Log::info('product seen', ['productId' => $payload->productId]);\n    }"));

// ---- frontends: an Angular and a Vue shell, each with one Angular, one Vue and one React microfrontend on the real Products API
pso(root, "create", "fei", "ng", "--framework", "angular");
pso(root, "create", "fei", "vu", "--framework", "vue");
const SHORT = { angular: "an", vue: "vu", react: "re" };
const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const productsService = (domain) => `import type { PsoApi } from "@pso/frontend";
import type { Item } from "../models/item.ts";

/** Application code: the Products API of the orchestrator (POST/GET/DELETE /products; errors are RFC 9457 problems). */
export interface Product extends Item { sku: string; price: string }
export const ${camel(domain)}Service = (api: PsoApi) => ({
  findAll: async (signal?: AbortSignal): Promise<Product[]> => (await api.get<{ items: Product[] }>("/products", { query: { size: 100, sort: "createdAt,desc" }, ...(signal ? { signal } : {}) })).items,
  findById: (id: string, signal?: AbortSignal) => api.get<Product>(\`/products/\${encodeURIComponent(id)}\`, signal ? { signal } : {}),
  create: (p: { sku: string; name: string; price: string }) => api.post<Product>("/products", p, { idempotencyKey: crypto.randomUUID() }),
  remove: (id: string) => api.delete(\`/products/\${encodeURIComponent(id)}\`),
});
`;
const ANGULAR_CRUD = `import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from "@angular/core";
import { RouterLink } from "@angular/router";
import { PsoApiError, injectPsoContext } from "@pso/frontend-angular";
import { pannngService, type Product } from "../services/panng.service";

/** Products (application code): list, create, delete, the orchestrator's problems, and live events from the "products" channel. */
@Component({
  selector: "mei-panng-home",
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: "mx-auto block max-w-4xl", "data-pso-framework": "angular" },
  styles: [\`h1 { font-variant-numeric: tabular-nums; } .pso-live { border-left: 3px solid var(--pso-brand); }\`],
  template: \`
    <h1 class="text-2xl font-semibold">Products</h1>
    <form class="mt-4 flex flex-wrap gap-2" data-pso="create-form" (submit)="create($event)">
      <input name="sku" placeholder="SKU" class="rounded-pso border border-line bg-surface px-2 py-1" [value]="sku()" (input)="sku.set($any($event.target).value)" />
      <input name="name" placeholder="Name" class="rounded-pso border border-line bg-surface px-2 py-1" [value]="name()" (input)="name.set($any($event.target).value)" />
      <input name="price" placeholder="12.50" class="rounded-pso border border-line bg-surface px-2 py-1" [value]="price()" (input)="price.set($any($event.target).value)" />
      <button type="submit" class="rounded-pso bg-brand px-3 py-1 text-brand-fg">Create</button>
    </form>
    @if (problem(); as p) { <p role="alert" data-pso="problem" class="mt-3 text-sm text-bad">{{ p }}</p> }
    <ul class="mt-4 divide-y divide-line rounded-pso border border-line bg-surface" data-pso="products">
      @for (it of items(); track it.id) { <li class="flex items-center justify-between px-4 py-2 text-sm"><a [routerLink]="[it.id]">{{ it.sku }} {{ it.name }}</a><button type="button" class="text-bad" (click)="remove(it)">Delete</button></li> }
    </ul>
    <section class="pso-live mt-6 pl-3 text-sm" data-pso="live"><h2 class="font-medium">Live events ({{ connection() }})</h2>@for (e of events(); track $index) { <p data-pso="event">{{ e }}</p> }</section>
  \`,
})
export default class HomePage {
  private readonly ctx = injectPsoContext();
  protected readonly items = signal<Product[]>([]);
  protected readonly problem = signal<string | null>(null);
  protected readonly events = signal<string[]>([]);
  protected readonly connection = signal(this.ctx().channels.state);
  protected readonly sku = signal(""); protected readonly name = signal(""); protected readonly price = signal("");
  private readonly svc = () => pannngService(this.ctx().api);
  constructor() {
    const off = this.ctx().channels.subscribe<{ sku: string }>("products", (e) => this.events.update((l) => [\`\${e.type} \${e.payload.sku}\`, ...l]));
    const offState = this.ctx().channels.onStateChange((s) => this.connection.set(s));
    inject(DestroyRef).onDestroy(() => { off(); offState(); });
    void this.load();
  }
  private explain(e: unknown): string { return e instanceof PsoApiError && e.problem ? \`\${e.status} \${e.problem.title ?? ""} (\${e.problem.code ?? ""})\` : String((e as Error).message); }
  protected async load(): Promise<void> { try { this.items.set(await this.svc().findAll()); } catch (e) { this.problem.set(this.explain(e)); } }
  protected async create(ev: Event): Promise<void> {
    ev.preventDefault(); this.problem.set(null);
    try { await this.svc().create({ sku: this.sku(), name: this.name(), price: this.price() }); this.ctx().notifications.notify(\`\${this.sku()} created\`, { level: "success" }); await this.load(); }
    catch (e) { this.problem.set(this.explain(e)); }
  }
  protected async remove(p: Product): Promise<void> { this.problem.set(null); try { await this.svc().remove(p.id); await this.load(); } catch (e) { this.problem.set(this.explain(e)); } }
}
`.split("pannngService").join(camel("panng") + "Service");
const VUE_CRUD = `<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import { RouterLink } from "vue-router";
import { PsoApiError, useMeiLink, usePsoContext } from "@pso/frontend-vue";
import { pvuvuService, type Product } from "../services/pvuvu.service.ts";
import { outputPath } from "../lib/outputs.mjs";

// Products (application code): list, create, delete, the orchestrator's problems, and live events from the "products" channel
const ctx = usePsoContext();
const link = useMeiLink();
const items = ref<Product[]>([]);
const problem = ref<string | null>(null);
const events = ref<string[]>([]);
const connection = ref<string>(ctx.value.channels.state);
const form = ref({ sku: "", name: "", price: "" });
const svc = () => pvuvuService(ctx.value.api);
const explain = (e: unknown) => (e instanceof PsoApiError && e.problem ? \`\${e.status} \${e.problem.title ?? ""} (\${e.problem.code ?? ""})\` : String((e as Error).message));
async function load() { try { items.value = await svc().findAll(); } catch (e) { problem.value = explain(e); } }
async function create() {
  problem.value = null;
  try { await svc().create({ ...form.value }); ctx.value.notifications.notify(\`\${form.value.sku} created\`, { level: "success" }); await load(); }
  catch (e) { problem.value = explain(e); }
}
async function remove(p: Product) { problem.value = null; try { await svc().remove(p.id); await load(); } catch (e) { problem.value = explain(e); } }
const off = ctx.value.channels.subscribe<{ sku: string }>("products", (e) => { events.value = [\`\${e.type} \${e.payload.sku}\`, ...events.value]; });
const offState = ctx.value.channels.onStateChange((s) => { connection.value = s; });
onBeforeUnmount(() => { off(); offState(); });
void load();
</script>

<template>
  <div class="mx-auto max-w-4xl" data-pso-framework="vue">
    <h1 class="text-2xl font-semibold">Products</h1>
    <form class="mt-4 flex flex-wrap gap-2" data-pso="create-form" @submit.prevent="create">
      <input v-model="form.sku" name="sku" placeholder="SKU" class="rounded-pso border border-line bg-surface px-2 py-1" />
      <input v-model="form.name" name="name" placeholder="Name" class="rounded-pso border border-line bg-surface px-2 py-1" />
      <input v-model="form.price" name="price" placeholder="12.50" class="rounded-pso border border-line bg-surface px-2 py-1" />
      <button type="submit" class="rounded-pso bg-brand px-3 py-1 text-brand-fg">Create</button>
    </form>
    <p v-if="problem" role="alert" data-pso="problem" class="mt-3 text-sm text-bad">{{ problem }}</p>
    <ul class="mt-4 divide-y divide-line rounded-pso border border-line bg-surface" data-pso="products">
      <li v-for="it in items" :key="it.id" class="flex items-center justify-between px-4 py-2 text-sm"><RouterLink :to="link(it.id)">{{ it.sku }} {{ it.name }}</RouterLink><button type="button" class="text-bad" @click="remove(it)">Delete</button></li>
    </ul>
    <section class="mt-6 border-l-2 border-brand pl-3 text-sm" data-pso="live"><h2 class="font-medium">Live events ({{ connection }})</h2><p v-for="(e, i) in events" :key="i" data-pso="event">{{ e }}</p></section>
  </div>
</template>
`.split("pvuvuService").join(camel("pvuvu") + "Service");
for (const host of ["ng", "vu"]) for (const fw of ["angular", "vue", "react"]) {
  const domain = `p${SHORT[fw]}${host}`;
  pso(root, "create", "mei", domain, "--framework", fw, "--host", `fei-${host}`, "--register", "--scopes", "products:read");
  // application code: this application's data is the Products API of the orchestrator (a page of products), not /<domain>
  write(`frontends/modules/mei-${domain}/src/services/${domain}.service.ts`, productsService(domain));
}
// two microfrontends get the full CRUD screen (create, delete, Problem Details, live Channels events): Angular in the Angular shell, Vue in the Vue shell
write("frontends/modules/mei-pannng/src/pages/home.page.ts".replace("pannng", "panng"), ANGULAR_CRUD);
write("frontends/modules/mei-pvuvu/src/pages/HomePage.vue", VUE_CRUD);
pso(root, "validate");
pso(root, "frontend:validate");
pso(root, "infra:plan");
if (install) pso(root, "frontend:install");
console.log(`\necosystem workspace created in ${root}`);
