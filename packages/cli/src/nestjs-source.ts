import { addNamedImport } from "./ts-edit.ts";

/**
 * The generators write one source for every orchestrator; what NestJS spells differently is translated here, in one place: the decorators
 * of controllers and parameters, and @Injectable. Modules, routes, DTOs, contracts, mappers, guards and filters are the same text.
 */
const NEST = ["Body", "Controller", "Delete", "Get", "Injectable", "Param", "Patch", "Post", "Put", "Query"];

/** Moves the names NestJS owns from the import of @pso/http to one of @nestjs/common. */
function splitImport(text: string): string {
  return text.replace(/^import \{ ([^}]+) \} from "@pso\/http";\n/m, (_m, list: string) => {
    const names = list.split(",").map((x) => x.trim()).filter((x) => x !== "RestController");
    const line = (own: string[], from: string): string => (own.length ? `import { ${own.join(", ")} } from "${from}";\n` : "");
    return line(names.filter((x) => NEST.includes(x)), "@nestjs/common") + line(names.filter((x) => !NEST.includes(x)), "@pso/http");
  });
}

const INJECTED = "other providers of the module, Upstream, UpstreamClient, Dispatch.", INJECTED_HERE = "other providers of the module, UpstreamClient, Dispatch.";
/** The same class for a Fastify orchestrator, which keeps the decorators of @pso/http but has no Upstream (relay() takes its place). */
export const fastifyInjectable = (text: string): string => text.replace(INJECTED, INJECTED_HERE);

/** A provider, service, hook or client written with @Injectable of @pso/http. */
export const nestInjectable = (text: string): string => splitImport(text).replace(INJECTED, INJECTED_HERE);

/** A controller written with the decorators of @pso/http. */
export function nestController(text: string): string {
  let rules = false;
  const out = splitImport(text)
    .replace(/@Controller\(\)\n@RestController\(("[^"]*")\)/, "@Controller($1)")
    .replace(/@Body\((\w+)\) /g, "@Body() ")
    .replace(/@(Param|Query)\("(\w+)", (\w+|\{[^}]*\})\)/g, (_m, d: string, name: string, spec: string) => { rules = true; return `@${d}("${name}", check(${spec}))`; });
  return rules ? addNamedImport(out, "@pso/nestjs", ["check"]) : out;
}
