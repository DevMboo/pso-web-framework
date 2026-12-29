/** What `pso make:<kind>` writes in a NestJS service (runtimes/nestjs-make.ts), inside src/modules/<module>/. */
export const NESTJS_MAKE = {
  module: "MODULE.pso.ts, listed in src/modules/index.ts", controller: "a controller in controllers/", service: "the rules in services/", dto: "a body in dto/request/ or, with --response, an answer in dto/response/",
  mapper: "a conversion in mappers/", provider: "a call to another service in providers/", repository: "the queries on an entity in repositories/", entity: "a table's row in entities/", contract: "shared types in contracts/",
  client: "a typed client of another service in providers/ and contracts/",
} as const;
